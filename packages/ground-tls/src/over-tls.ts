import type { App, CloseReason, Host, Json } from '@klgs/ground-network';
import { tlsClient, tlsClose, tlsRead, tlsServer, tlsWrite } from './session';
import type { TlsOptions, TlsState } from './session';

export interface TlsRecord { atMs: number; peer: string; /** `opened`, or why the session failed. */ event: string }
interface Kept {
  /** Used by `overTls` only. */
  sessions: Record<number, { tls: TlsState | null; incoming: boolean; peer: string; open: boolean; /** The program ended it. */ ending: boolean }>;
  keyLog: string[];
  log: TlsRecord[];
}
const keptOf = (h: Host): Kept => h.state.tls as unknown as Kept;

/** Random bytes from the seed of the network. Repeatable, so not secret from anybody who has that seed. */
export const randomFrom = (h: Host) => (n: number): Uint8Array => Uint8Array.from({ length: n }, () => Math.floor(h.random() * 256));

const LIMIT = 5000, HANDSHAKE_MS = 30_000, MAX_SESSIONS = 32, TIMER = 'tls handshake';
const add = <T>(list: T[], ...more: T[]): void => { list.push(...more); if (list.length > LIMIT) list.splice(0, list.length - LIMIT); };

/** Runs a program that uses TCP over TLS. The program does not change: it sees a connection when the handshake is complete. Its state must not use the name `tls`. */
export function overTls(inner: App, o: TlsOptions): App {
  const drop = (h: Host, c: number, event: string | null, reason: CloseReason): void => {
    const k = keptOf(h), x = k.sessions[c];
    delete k.sessions[c];
    if (event) add(k.log, { atMs: h.nowMs, peer: x.peer, event });
    if (x.open || !x.incoming) inner.close?.(view(h), c, reason);
  };
  const view = (h: Host): Host => ({
    machine: h.machine, state: h.state, get nowMs() { return h.nowMs; },
    random: () => h.random(), address: (m) => h.address(m), bind: () => h.bind(), release: (p) => h.release(p),
    sendTo: (to, port, data, from) => h.sendTo(to, port, data, from),
    after: (ms, name, value) => h.after(ms, name, value),
    connect: (to, port) => {
      const c = h.connect(to, port);
      keptOf(h).sessions[c] = { tls: null, incoming: false, peer: h.address(to), open: false, ending: false };
      h.after(HANDSHAKE_MS, TIMER, c);
      return c;
    },
    write: (c, data) => { const x = keptOf(h).sessions[c]; if (x?.open && !x.ending && x.tls!.stage !== 'closed') h.write(c, tlsWrite(x.tls!, data)); },
    end: (c) => {
      const x = keptOf(h).sessions[c];
      if (x?.ending) return;
      if (x) x.ending = true;
      if (x?.tls) h.write(c, tlsClose(x.tls));
      h.end(c);
    },
  });
  return {
    udp: inner.udp, tcp: inner.tcp,
    start: (h) => {
      const { keyLog = [], log = [] } = (h.state.tls ?? {}) as unknown as Partial<Kept>;
      h.state.tls = { sessions: {}, keyLog, log } satisfies Kept as unknown as Json;
      inner.start?.(view(h));
    },
    datagram: (h, d) => inner.datagram?.(view(h), d),
    timer: (h, name, value) => {
      if (name !== TIMER) { inner.timer?.(view(h), name, value); return; }
      const c = value as number, x = keptOf(h).sessions[c];
      if (!x || x.open || x.ending) return;
      h.end(c); drop(h, c, 'no answer', 'timeout');
    },
    open: (h, c, peer, incoming) => {
      const { sessions } = keptOf(h);
      if (incoming) {
        if (Object.values(sessions).filter((x) => x.incoming && x.peer === peer.ip).length >= MAX_SESSIONS) { h.end(c); return; }
        sessions[c] = { tls: tlsServer(), incoming, peer: peer.ip, open: false, ending: false };
        h.after(HANDSHAKE_MS, TIMER, c);
        return;
      }
      if (!sessions[c] || sessions[c].ending) return;
      const { state, send } = tlsClient(o, randomFrom(h));
      sessions[c].tls = state;
      h.write(c, send);
    },
    data: (h, c, data) => {
      const k = keptOf(h), x = k.sessions[c];
      if (!x?.tls || x.ending) return;
      const r = tlsRead(x.tls, data, o, { nowMs: h.nowMs, random: randomFrom(h) });
      add(k.keyLog, ...r.keyLog);
      if (r.send.length) h.write(c, r.send);
      if (r.opened) {
        x.open = true;
        add(k.log, { atMs: h.nowMs, peer: x.peer, event: 'opened' });
        inner.open?.(view(h), c, { ip: x.peer, port: 0 }, x.incoming);
      }
      // The program can end the connection inside each call.
      for (const d of r.data) if (!x.ending) inner.data?.(view(h), c, d);
      if (!r.ended || x.ending) return;
      h.end(c);
      const clean = r.ended.alert === 'close_notify';
      drop(h, c, clean ? null : `${r.ended.by === 'here' ? 'failed' : 'refused by the other end'}: ${r.ended.reason}`, clean ? 'finished' : 'reset');
    },
    close: (h, c, reason) => {
      const x = keptOf(h).sessions[c];
      // Without a closing alert, somebody can have cut the connection.
      if (x?.ending) drop(h, c, null, reason);
      else if (x) drop(h, c, x.open ? 'cut without a closing alert' : `failed: connection ${reason}`, x.open && reason === 'finished' ? 'reset' : reason);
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
