import { createDecipheriv, createHmac, X509Certificate } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { readPcapng, selfSignedCertificate, tcpConversation, tlsSession, writePcapng } from '../src/index';
import { parseTcp, reassemble } from './frames';

const day = 86_400_000;
const { cert, key } = selfSignedCertificate('service.example', new Date(Date.now() - day), new Date(Date.now() + day));
const messages = [
  { from: 'client' as const, data: new TextEncoder().encode('request 1: value of item A') },
  { from: 'server' as const, data: Uint8Array.from({ length: 40_000 }, (_, i) => (i * 7) & 0xff) },
  { from: 'client' as const, data: new TextEncoder().encode('request 2: value of item B') },
];

/** Splits a stream into TLS records. */
function records(stream: Uint8Array) {
  const out: { type: number; header: Uint8Array; body: Uint8Array }[] = [];
  for (let at = 0; at < stream.length;) {
    const length = (stream[at + 3] << 8) | stream[at + 4];
    expect(at + 5 + length).toBeLessThanOrEqual(stream.length);
    out.push({ type: stream[at], header: stream.subarray(at, at + 5), body: stream.subarray(at + 5, at + 5 + length) });
    at += 5 + length;
  }
  return out;
}

/** HKDF-Expand-Label of RFC 8446 section 7.1 with an empty context, for outputs of at most one hash. */
function expandLabel(secret: Buffer, label: string, length: number): Buffer {
  const full = Buffer.from(`tls13 ${label}`);
  const info = Buffer.concat([Buffer.of(0, length, full.length), full, Buffer.of(0, 1)]);
  return createHmac('sha384', secret).update(info).digest().subarray(0, length);
}

/** Decrypts one TLS_AES_256_GCM_SHA384 record and returns the content and its type (RFC 8446 section 5.2). */
function decrypt(secret: Buffer, sequence: number, r: { header: Uint8Array; body: Uint8Array }) {
  const nonce = Buffer.from(expandLabel(secret, 'iv', 12));
  nonce.writeUInt32BE((nonce.readUInt32BE(8) ^ sequence) >>> 0, 8);
  const d = createDecipheriv('aes-256-gcm', expandLabel(secret, 'key', 32), nonce);
  d.setAAD(r.header);
  d.setAuthTag(r.body.subarray(r.body.length - 16));
  const plain = Buffer.concat([d.update(r.body.subarray(0, r.body.length - 16)), d.final()]);
  let end = plain.length - 1;
  while (plain[end] === 0) end--;
  return { type: plain[end], data: plain.subarray(0, end) };
}

describe('certificate', () => {
  it('is a valid self-signed certificate for the host', () => {
    const c = new X509Certificate(cert);
    expect(c.verify(c.publicKey)).toBe(true);
    expect(c.checkHost('service.example')).toBe('service.example');
    expect(c.subject).toBe('CN=service.example');
  });
  it('writes years after 2049', () => {
    const c = new X509Certificate(selfSignedCertificate('a.example', new Date('2049-01-02T03:04:05Z'), new Date('2051-01-02T03:04:05Z')).cert);
    expect([new Date(c.validFrom).getUTCFullYear(), new Date(c.validTo).getUTCFullYear()]).toEqual([2049, 2051]);
  });
});

describe('tls session', () => {
  it('logs the TLS 1.3 secrets and labels the flights', async () => {
    const s = await tlsSession({ cert, key, serverName: 'service.example', messages });
    const lines = s.keyLog.trimEnd().split('\n');
    for (const l of lines) expect(l).toMatch(/^[A-Z0-9_]+ [0-9a-f]{64} [0-9a-f]{96}$/);
    expect(lines.map((l) => l.split(' ')[0])).toEqual(expect.arrayContaining([
      'CLIENT_HANDSHAKE_TRAFFIC_SECRET', 'SERVER_HANDSHAKE_TRAFFIC_SECRET', 'CLIENT_TRAFFIC_SECRET_0', 'SERVER_TRAFFIC_SECRET_0',
    ]));
    expect(s.flights.map((f) => `${f.from} ${f.stage}`)).toEqual([
      'client handshake', 'server handshake', 'client handshake', 'server handshake', 'client 0', 'server 1', 'client 2', 'client close', 'server close',
    ]);
    for (const f of s.flights) records(f.data);
    expect(Buffer.from(s.flights[0].data).includes('service.example')).toBe(true);
  });

  it('is decrypted from a capture file with only its embedded key log', async () => {
    const s = await tlsSession({ cert, key, serverName: 'service.example', messages });
    const client = { ip: '192.0.2.10', port: 49200 };
    const server = { ip: '198.51.100.20', port: 443 };
    const openNs = 1_750_000_000_000_000_000n;
    const packets = tcpConversation({
      client, server, openNs, writes: s.flights.map((f, i) => ({ from: f.from, data: f.data, timeNs: openNs + BigInt(i + 1) * 10_000_000n })),
      close: { from: 'client', timeNs: openNs + 200_000_000n },
    });
    const [file] = readPcapng(writePcapng({ tlsKeyLog: s.keyLog, packets }));
    const segments = file.packets.map((p) => parseTcp(p.data));

    for (const [from, end] of [['client', client], ['server', server]] as const) {
      const line = file.tlsKeyLog.split('\n').find((l) => l.startsWith(`${from.toUpperCase()}_TRAFFIC_SECRET_0 `))!;
      const secret = Buffer.from(line.split(' ')[2], 'hex');
      const stream = reassemble(segments, `${end.ip}:${end.port}`);
      expect(stream).toEqual(Uint8Array.from(Buffer.concat(s.flights.filter((f) => f.from === from).map((f) => f.data))));
      // Records of the handshake use other keys, so the application records start at the first one this secret opens.
      const encrypted = records(stream).filter((r) => r.type === 23);
      const opens = (r: (typeof encrypted)[number]): boolean => { try { decrypt(secret, 0, r); return true; } catch { return false; } };
      const first = encrypted.findIndex(opens);
      expect(first).toBeGreaterThan(0);
      const plain = encrypted.slice(first).map((r, i) => decrypt(secret, i, r));
      const data = Buffer.concat(plain.filter((p) => p.type === 23).map((p) => p.data));
      expect(data.equals(Buffer.concat(messages.filter((m) => m.from === from).map((m) => m.data)))).toBe(true);
      expect(plain[plain.length - 1].type).toBe(21); // The closing alert.
    }
  });

  it('fails when the server has no usable certificate', async () => {
    const other = selfSignedCertificate('a.example', new Date(0), new Date(day));
    await expect(tlsSession({ cert, key: other.key, serverName: 'service.example', messages })).rejects.toThrow();
    await expect(tlsSession({ cert, key, serverName: 'service.example', messages: [{ from: 'client', data: new Uint8Array(0) }] })).rejects.toThrow('empty');
  });
});
