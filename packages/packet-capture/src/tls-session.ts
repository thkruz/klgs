import { duplexPair } from 'node:stream';
import type { Duplex } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import { connect, TLSSocket } from 'node:tls';
import { concat } from './bytes';
import type { Side } from './tcp-conversation';

export interface TlsMessage { from: Side; data: Uint8Array }

export interface TlsSessionOptions {
  /** Server certificate and private key, PEM text. */
  cert: string;
  key: string;
  /** Host name the client asks for (SNI). */
  serverName: string;
  /** Application data, sent one message at a time in this order. */
  messages: TlsMessage[];
}

/** Bytes that one side put on the wire in one go: whole TLS records, ready to be one write of a TCP conversation. */
export interface TlsFlight {
  from: Side;
  data: Uint8Array;
  /** The handshake (which includes the session tickets), the index of the message carried, or the closing alerts. */
  stage: 'handshake' | 'close' | number;
}

export interface TlsSession {
  flights: TlsFlight[];
  /** The key log in SSLKEYLOGFILE format, one line per secret. */
  keyLog: string;
}

/** Records everything written to one end of the pair. */
function tap(end: Duplex, seen: (data: Uint8Array) => void): void {
  const write = end._write.bind(end);
  end._write = (chunk: Uint8Array, encoding, done) => { seen(Uint8Array.from(chunk)); write(chunk, encoding, done); };
}

/** Lets work that is already queued on both ends finish. */
async function settle(): Promise<void> { for (let i = 0; i < 10; i++) await tick(); }

/**
 * Runs a real TLS 1.3 session between a client and a server in memory and returns the exact bytes each side sent.
 * The client does not verify the certificate, because both sides are simulated.
 * Keys and random values are new every time, so two runs never give the same bytes.
 */
export async function tlsSession(o: TlsSessionOptions): Promise<TlsSession> {
  const flights: TlsFlight[] = [];
  let stage: TlsFlight['stage'] = 'handshake';
  const record = (from: Side) => (data: Uint8Array): void => {
    const last = flights[flights.length - 1];
    if (last && last.from === from && last.stage === stage) last.data = concat([last.data, data]);
    else flights.push({ from, data, stage });
  };
  const [clientEnd, serverEnd] = duplexPair();
  tap(clientEnd, record('client'));
  tap(serverEnd, record('server'));

  const version = { minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' } as const;
  const server = new TLSSocket(serverEnd, { isServer: true, cert: o.cert, key: o.key, ...version });
  const client = connect({ socket: clientEnd, servername: o.serverName, rejectUnauthorized: false, ...version });
  const keyLines: Buffer[] = [];
  client.on('keylog', (line: Buffer) => keyLines.push(line));

  const received = { client: 0, server: 0 };
  let progress = (): void => {};
  client.on('data', (d: Buffer) => { received.client += d.length; progress(); });
  server.on('data', (d: Buffer) => { received.server += d.length; progress(); });

  let fail: (e: Error) => void = () => {};
  const failed = new Promise<never>((_, reject) => { fail = reject; });
  failed.catch(() => {});
  client.on('error', fail);
  server.on('error', fail);
  const step = (start: (done: () => void) => void): Promise<void> => Promise.race([new Promise<void>(start), failed]);

  try {
    await step((done) => {
      let open = 0;
      const one = (): void => { if (++open === 2) done(); };
      client.once('secureConnect', one);
      server.once('secure', one);
    });
    await settle();
    for (const [index, m] of o.messages.entries()) {
      if (!m.data.length) throw new RangeError(`message ${index} is empty`);
      stage = index;
      const to: Side = m.from === 'client' ? 'server' : 'client';
      const goal = received[to] + m.data.length;
      await step((done) => {
        progress = () => { if (received[to] >= goal) done(); };
        (m.from === 'client' ? client : server).write(m.data);
      });
      await settle();
    }
    stage = 'close';
    await step((done) => {
      server.once('end', () => server.end());
      client.once('end', done);
      client.end();
    });
    await settle();
  } finally {
    client.destroy();
    server.destroy();
  }
  return { flights, keyLog: Buffer.concat(keyLines).toString('ascii') };
}
