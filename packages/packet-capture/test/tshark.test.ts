import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  arpReply, arpRequest, dnsQuery, dnsResponse, ntpRequest, ntpResponse, selfSignedCertificate, tcpConversation, tlsSession, udpFrame, writePcapng,
} from '../src/index';

// Runs only when the TSHARK environment variable holds the path of the tshark program.
const tshark = process.env.TSHARK;

describe.skipIf(!tshark)('tshark', () => {
  let dir = '';
  let file = '';
  const run = (...args: string[]): string => execFileSync(
    tshark!, ['-n', '-r', file, '-o', 'tcp.check_checksum:TRUE', '-o', 'udp.check_checksum:TRUE', '-o', 'ip.check_checksum:TRUE', ...args], { encoding: 'utf8' },
  );

  beforeAll(async () => {
    const openNs = 1_750_000_000_000_000_000n;
    const client = { ip: '192.0.2.10', port: 49200 };
    const server = { ip: '192.0.2.20', port: 443 };
    const query = { source: { ip: client.ip, port: 53000 }, destination: { ip: '192.0.2.53', port: 53 } };
    const clock = { source: { ip: client.ip, port: 123 }, destination: { ip: '192.0.2.123', port: 123 } };
    const back = (e: typeof query) => ({ source: e.destination, destination: e.source });
    const request = ntpRequest(openNs);
    const s = await tlsSession({
      ...selfSignedCertificate('service.example', new Date(Date.now() - 1000), new Date(Date.now() + 86_400_000)), serverName: 'service.example',
      messages: [{ from: 'client', data: new TextEncoder().encode('plain text from the client') }, { from: 'server', data: new TextEncoder().encode('plain text from the server') }],
    });
    const frames = [
      arpRequest({ senderIp: client.ip, targetIp: server.ip }), arpReply({ senderIp: server.ip, targetIp: client.ip }),
      udpFrame({ ...query, payload: dnsQuery({ id: 1, name: 'service.example' }) }),
      udpFrame({ ...back(query), payload: dnsResponse({ id: 1, name: 'service.example', address: server.ip }) }),
      udpFrame({ ...clock, payload: request }),
      udpFrame({ ...back(clock), payload: ntpResponse({ request, receiveNs: openNs, transmitNs: openNs, referenceIp: '203.0.113.1' }) }),
    ];
    dir = mkdtempSync(join(tmpdir(), 'packet-capture-'));
    file = join(dir, 'test.pcapng');
    writeFileSync(file, writePcapng({
      tlsKeyLog: s.keyLog,
      names: [{ ip: server.ip, names: ['service.example'] }],
      packets: [
        ...frames.map((data, i) => ({ timeNs: openNs + BigInt(i) * 1_000_000n, data, comments: [`frame ${i + 1}`] })),
        ...tcpConversation({
          client, server, openNs: openNs + 10_000_000n, close: { from: 'client', timeNs: openNs + 200_000_000n },
          writes: s.flights.map((f, i) => ({ from: f.from, data: f.data, timeNs: openNs + BigInt(i + 2) * 10_000_000n })),
        }),
      ],
    }));
  });
  afterAll(() => { if (dir) rmSync(dir, { recursive: true }); });

  it('finds no malformed packet, bad checksum or TCP problem', () => {
    expect(run('-Y', '_ws.malformed || ip.checksum.status == 0 || udp.checksum.status == 0 || tcp.checksum.status == 0 || tcp.analysis.flags')).toBe('');
    expect(run('-Y', 'dns || ntp || arp', '-T', 'fields', '-e', 'frame.comment').trim().split(/\r?\n/)).toEqual([1, 2, 3, 4, 5, 6].map((n) => `frame ${n}`));
  });
  it('decrypts the TLS session with the embedded key log', () => {
    const text = run('-q', '-z', 'follow,tls,ascii,0');
    expect(text).toContain('plain text from the client');
    expect(text).toContain('plain text from the server');
  });
});
