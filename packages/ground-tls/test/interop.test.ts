// The other end is the TLS of Node, which is OpenSSL.
import { connect as tcpConnect, createServer as tcpServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { randomBytes } from 'node:crypto';
import { connect, createServer } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { tlsClient, tlsPeer, tlsRead, tlsServer, tlsWrite } from '../src/index';
import type { TlsOptions, TlsState } from '../src/index';
import { issue, root } from './identities';

// OpenSSL checks dates with the real clock.
const now = { notBefore: new Date(Date.now() - 1e6), notAfter: new Date(Date.now() + 1e9) };
const ca = issue('Interop Root', { authority: true, ...now }), node = issue('node', { hosts: ['server.example'], nodeId: 'ipn:7.0', issuer: ca, ...now });
const random = (n: number): Uint8Array => Uint8Array.from(randomBytes(n)), big = Buffer.alloc(100_000, 'abcdefg');
const closers: (() => void)[] = [];
afterEach(() => { for (const c of closers.splice(0)) c(); });

/** Runs one end over a socket and gives back what the other end sent, after `size` bytes. */
function drive(socket: Socket, state: TlsState, o: TlsOptions, size: number, say?: Uint8Array): Promise<Buffer> {
  return new Promise((done, fail) => {
    const got: Uint8Array[] = [];
    let length = 0;
    socket.on('error', fail);
    socket.on('data', (d: Buffer) => {
      const r = tlsRead(state, Uint8Array.from(d), o, { nowMs: Date.now(), random });
      if (r.send.length) socket.write(r.send);
      if (r.ended && r.ended.alert !== 'close_notify') { fail(new Error(`${r.ended.by}: ${r.ended.reason}`)); return; }
      if (r.opened && say) socket.write(tlsWrite(state, say));
      for (const x of r.data) { got.push(x); length += x.length; if (!say) socket.write(tlsWrite(state, x)); }
      if (length >= size) done(Buffer.concat(got));
    });
  });
}

describe('with the TLS of Node', () => {
  it('works as a client that shows a certificate', async () => {
    let seen: string | undefined, protocol: string | null = null;
    const far = createServer({ ...node, ca: ca.cert, requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3' }, (s) => { seen = s.getPeerCertificate().subject.CN as string; protocol = s.getProtocol(); s.pipe(s); });
    await new Promise<void>((r) => { far.listen(0, '127.0.0.1', r); });
    closers.push(() => far.close());
    const socket = tcpConnect((far.address() as AddressInfo).port, '127.0.0.1');
    closers.push(() => socket.destroy());
    const o: TlsOptions = { identity: node, trust: [ca.cert], serverName: 'server.example' }, { state, send } = tlsClient(o, random);
    socket.write(send);
    expect((await drive(socket, state, o, big.length, big)).equals(big)).toBe(true);
    expect([seen, protocol, tlsPeer(state)?.nodeIds]).toEqual(['node', 'TLSv1.3', ['ipn:7.0']]);
  });

  it('works as a server that asks for a certificate', async () => {
    const state = tlsServer(), o: TlsOptions = { identity: node, trust: [ca.cert], requireClient: true };
    let problem: unknown;
    const near = tcpServer((s) => { closers.push(() => s.destroy()); drive(s, state, o, Infinity).catch((e: unknown) => { problem = e; }); });
    await new Promise<void>((r) => { near.listen(0, '127.0.0.1', r); });
    closers.push(() => near.close());
    const far = connect({ port: (near.address() as AddressInfo).port, host: '127.0.0.1', servername: 'server.example', ca: ca.cert, ...node });
    closers.push(() => far.destroy());
    const back = await new Promise<Buffer>((done, fail) => {
      const got: Buffer[] = [];
      far.on('error', fail); far.on('secureConnect', () => far.write(big));
      far.on('data', (d: Buffer) => { got.push(d); const all = Buffer.concat(got); if (all.length >= big.length) done(all); });
    });
    expect(back.equals(big)).toBe(true);
    expect([problem, far.authorized, far.getProtocol(), tlsPeer(state)?.nodeIds]).toEqual([undefined, true, 'TLSv1.3', ['ipn:7.0']]);
  });

  it('gets the same answer about a certificate of an unknown authority', async () => {
    const near = tcpServer((s) => { closers.push(() => s.destroy()); drive(s, tlsServer(), { identity: node, trust: [] }, Infinity).catch(() => {}); });
    await new Promise<void>((r) => { near.listen(0, '127.0.0.1', r); });
    closers.push(() => near.close());
    const code = await new Promise((done) => { connect({ port: (near.address() as AddressInfo).port, host: '127.0.0.1', servername: 'server.example', ca: root.cert }).on('error', (e: NodeJS.ErrnoException) => done(e.code)); });
    expect(code).toBe('UNABLE_TO_VERIFY_LEAF_SIGNATURE');
  });
});
