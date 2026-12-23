import type { Address, App, CloseReason, Host, Json } from '@klgs/ground-network';
import { tlsClient, tlsClose, tlsRead, tlsServer, tlsWrite } from './session';
import type { TlsOptions, TlsState } from './session';

export interface TlsRecord { atMs: number; peer: string; /** `opened`, or why the session failed. */ event: string }
interface Session {
  tls: TlsState | null;
  incoming: boolean;
  peer: Address;
  open: boolean;
  /** The program ended it. */
  ending: boolean;
  /** What the program wrote before the handshake was complete. */
  waiting: Uint8Array[];
}
interface Kept {
  /** Used by `overTls` only. */
  sessions: Record<number, Session>;
  keyLog: string[];
  log: TlsRecord[];
}
const keptOf = (h: Host): Kept => h.state.tls as unknown as Kept;

/** Random bytes from the seed of the network. Repeatable, so not secret from anybody who has that seed. */
export const randomFrom = (h: Host) => (n: number): Uint8Array => Uint8Array.from({ length: n }, () => Math.floor(h.random() * 256));

const LIMIT = 5000, HANDSHAKE_MS = 30_000, MAX_SESSIONS = 32, TIMER = 'tls handshake';
const add = <T>(list: T[], ...more: T[]): void => { list.push(...more); if (list.length > LIMIT) list.splice(0, list.length - LIMIT); };

/** Sends what a program wrote, and its end. A session that failed can send nothing. */
function flush(h: Host, c: number, x: Session): void {
  if (x.tls!.stage === 'closed') return;
  for (const data of x.waiting.splice(0)) h.write(c, tlsWrite(x.tls!, data));
  if (x.ending) { h.write(c, tlsClose(x.tls!)); h.end(c); }
}

/**
 * The host as a program under `overTls` sees it. Use it to act as that program from outside: `tlsHost(net.host('ops', 'status')).write(...)`.
 * Without it, `net.host(...)` writes to the connection below TLS, which others can read and which breaks the session.
 */
export const tlsHost = (h: Host): Host => ({
  machine: h.machine, state: h.state, get on() { return h.on; }, get nowMs() { return h.nowMs; },
  random: () => h.random(), address: (m) => h.address(m), bind: () => h.bind(), release: (p) => h.release(p),
  sendTo: (to, port, data, from) => h.sendTo(to, port, data, from),
  after: (ms, name, value) => h.after(ms, name, value),
  connect: (to, port) => {
    const c = h.connect(to, port);
    keptOf(h).sessions[c] = { tls: null, incoming: false, peer: { ip: h.address(to), port }, open: false, ending: false, waiting: [] };
    h.after(HANDSHAKE_MS, TIMER, c);
    return c;
  },
  write: (c, data) => {
    const x = keptOf(h).sessions[c];
    if (!x || x.ending) return;
    x.waiting.push(Uint8Array.from(data));
    if (x.open) flush(h, c, x);
  },
  end: (c) => {
    const x = keptOf(h).sessions[c];
    if (!x || x.ending) return;
    x.ending = true;
    if (x.open) flush(h, c, x);
  },
});

/** Runs a program that uses TCP over TLS. The program does not change: it sees a connection when the handshake is complete. Its state must not use the name `tls`. */
export function overTls(inner: App, o: TlsOptions): App {
  const drop = (h: Host, c: number, event: string | null, reason: CloseReason): void => {
    const k = keptOf(h), x = k.sessions[c];
    delete k.sessions[c];
    if (event) add(k.log, { atMs: h.nowMs, peer: x.peer.ip, event });
    if (x.open || !x.incoming) inner.close?.(tlsHost(h), c, reason);
  };
  return {
    udp: inner.udp, tcp: inner.tcp,
    start: (h) => {
      const { keyLog = [], log = [] } = (h.state.tls ?? {}) as unknown as Partial<Kept>;
      h.state.tls = { sessions: {}, keyLog, log } satisfies Kept as unknown as Json;
      inner.start?.(tlsHost(h));
    },
    datagram: (h, d) => inner.datagram?.(tlsHost(h), d),
    timer: (h, name, value) => {
      if (name !== TIMER) { inner.timer?.(tlsHost(h), name, value); return; }
      const c = value as number, x = keptOf(h).sessions[c];
      if (!x || x.open) return;
      h.end(c); drop(h, c, 'no answer', 'timeout');
    },
    open: (h, c, peer, incoming) => {
      const { sessions } = keptOf(h);
      if (incoming) {
        if (Object.values(sessions).filter((x) => x.incoming && x.peer.ip === peer.ip).length >= MAX_SESSIONS) { h.end(c); return; }
        sessions[c] = { tls: tlsServer(), incoming, peer, open: false, ending: false, waiting: [] };
        h.after(HANDSHAKE_MS, TIMER, c);
        return;
      }
      if (!sessions[c]) return;
      const { state, send } = tlsClient(o, randomFrom(h));
      sessions[c].tls = state;
      h.write(c, send);
    },
    data: (h, c, data) => {
      const k = keptOf(h), x = k.sessions[c];
      if (!x?.tls) return;
      const r = tlsRead(x.tls, data, o, { nowMs: h.nowMs, random: randomFrom(h) });
      add(k.keyLog, ...r.keyLog);
      if (r.send.length) h.write(c, r.send);
      if (r.opened) {
        x.open = true;
        add(k.log, { atMs: h.nowMs, peer: x.peer.ip, event: 'opened' });
        flush(h, c, x);
        inner.open?.(tlsHost(h), c, x.peer, x.incoming);
      }
      for (const d of r.data) inner.data?.(tlsHost(h), c, d);
      if (!r.ended) return;
      const clean = x.open && r.ended.alert === 'close_notify';
      if (clean) tlsHost(h).end(c); else h.end(c);
      drop(h, c, clean ? null : `${r.ended.by === 'here' ? 'failed' : 'refused by the other end'}: ${r.ended.reason}`, clean ? 'finished' : 'reset');
    },
    close: (h, c, reason) => {
      const x = keptOf(h).sessions[c];
      if (!x) return;
      // Without a closing alert, somebody can have cut the connection.
      const cut = x.open && reason === 'finished';
      drop(h, c, cut ? 'cut without a closing alert' : x.open ? `connection ${reason}` : `failed: connection ${reason}`, cut ? 'reset' : reason);
    },
  };
}

/** For a program that uses `tlsRead` itself: keeps the key log and an event where `tlsKeyLog` and `tlsLog` find them. */
export function noteTls(h: Host, peer: string, keyLog: readonly string[], event?: string): void {
  const k = (h.state.tls ??= { sessions: {}, keyLog: [], log: [] }) as unknown as Kept;
  add(k.keyLog, ...keyLog);
  if (event) add(k.log, { atMs: h.nowMs, peer, event });
}

/** Lines for a TLS key log file. Whoever has them can read these sessions. */
export const tlsKeyLog = (h: Host): readonly string[] => keptOf(h)?.keyLog ?? [];
export const tlsLog = (h: Host): readonly TlsRecord[] => keptOf(h)?.log ?? [];
