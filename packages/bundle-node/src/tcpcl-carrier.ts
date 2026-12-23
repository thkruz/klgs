// TCPCL version 4 sessions, RFC 9174, without TLS. A session carries one bundle at a time, from the side that opened it.
import {
  encodeTcpcl, RefuseReason, RejectReason, SegmentFlag, TCPCL_PORT, TcpclDecoder, TermReason, TRANSFER_LENGTH_EXTENSION,
} from '@klgs/bundle-protocol';
import type { TcpclMessage } from '@klgs/bundle-protocol';
import type { Host } from '@klgs/ground-network';
import { nodeOf } from './integrity';
import { later, MAX_BUNDLE, stateOf } from './state';
import type { Carrier, TcpclSession } from './state';

const SEGMENT = 16_384;
/** Most sessions that one address can open. */
const MAX_SESSIONS = 16;
const NOTHING = new Uint8Array(0);
/** A session with smaller segments than this is not worth its messages. */
const MIN_SEGMENT = 64;
const CONTACT = encodeTcpcl({ kind: 'contact', canTls: false });

const join = (parts: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

export class TcpclCarrier {
  constructor(private readonly node: number, private readonly idleMs: number, private readonly up: Carrier) {}

  send(h: Host, next: number, machine: string, key: string, bytes: Uint8Array): void {
    const all = stateOf(h).tcpcl, sending = { key, bytes, id: 0, started: false };
    const open = Object.entries(all).find(([, s]) => s.outgoing && s.next === next && s.stage !== 'ending' && !s.sending);
    if (open) { open[1].sending = sending; this.startTransfer(h, Number(open[0]), open[1]); return; }
    const c = h.connect(machine, TCPCL_PORT);
    this.add(h, c, { outgoing: true, next, peer: h.address(machine), stage: 'connecting', sending });
  }

  open(h: Host, c: number, peer: string, incoming: boolean): void {
    if (incoming && Object.values(stateOf(h).tcpcl).filter((s) => !s.outgoing && s.peer === peer).length >= MAX_SESSIONS) { h.end(c); return; }
    if (incoming) { this.add(h, c, { outgoing: false, next: null, peer, stage: 'contact', sending: null }); return; }
    const s = stateOf(h).tcpcl[c];
    if (!s) return;
    s.stage = 'contact';
    h.write(c, CONTACT);
  }

  data(h: Host, c: number, data: Uint8Array): void {
    const s = stateOf(h).tcpcl[c];
    if (!s) return;
    s.lastMs = h.nowMs;
    // A decoder cannot be saved, so each call makes one. After the contact header it gets a copy of that first.
    const decoder = new TcpclDecoder({ maxFieldBytes: MAX_BUNDLE }), greeted = s.stage !== 'contact';
    if (greeted) decoder.push(CONTACT);
    const bytes = join([s.rest, data]);
    const messages = decoder.push(bytes);
    s.rest = bytes.slice(bytes.length - decoder.pending);
    for (const m of messages) { if (!stateOf(h).tcpcl[c]) return; this.message(h, c, s, m); }
    if (!decoder.problem || !stateOf(h).tcpcl[c]) return;
    const { problem } = decoder;
    if (problem.reason === 'version' && !s.outgoing) {
      // Section 4.3: the side that accepted says its own version first. The side that opened only closes.
      h.write(c, CONTACT);
      h.write(c, encodeTcpcl({ kind: 'sess-term', reply: false, reason: TermReason.versionMismatch }));
    }
    if (problem.reason === 'unknown-type') h.write(c, encodeTcpcl({ kind: 'reject', reason: RejectReason.typeUnknown, rejectedType: problem.type }));
    this.drop(h, c, `bad TCPCL data: ${problem.reason}`);
  }

  close(h: Host, c: number, reason: string): void {
    if (stateOf(h).tcpcl[c]) this.drop(h, c, `connection ${reason}`);
  }

  /** Looks at a session that can be idle. */
  timer(h: Host, c: number): void {
    const s = stateOf(h).tcpcl[c];
    if (!s) return;
    // The side that opened the session closes it first, so the two do not act together.
    const limit = s.outgoing ? this.idleMs : 2 * this.idleMs, quiet = h.nowMs - s.lastMs;
    if (quiet < limit) { later(h, limit - quiet, 'tcpcl', c); return; }
    if (s.stage !== 'ready' || s.sending) { this.drop(h, c, 'no answer'); return; }
    this.terminate(h, c, s, TermReason.idleTimeout);
    later(h, limit, 'tcpcl', c);
  }

  private add(h: Host, c: number, s: Pick<TcpclSession, 'outgoing' | 'next' | 'peer' | 'stage' | 'sending'>): void {
    stateOf(h).tcpcl[c] = { ...s, rest: NOTHING, segmentMru: 0, transferMru: 0, nextTransfer: 0, receiving: null, refused: null, lastMs: h.nowMs };
    later(h, s.outgoing ? this.idleMs : 2 * this.idleMs, 'tcpcl', c);
  }

  private terminate(h: Host, c: number, s: TcpclSession, reason: number): void {
    s.stage = 'ending'; s.lastMs = h.nowMs;
    h.write(c, encodeTcpcl({ kind: 'sess-term', reply: false, reason }));
  }

  /** Ends a session that cannot start. */
  private fail(h: Host, c: number, reason: string): void {
    h.write(c, encodeTcpcl({ kind: 'sess-term', reply: false, reason: TermReason.contactFailure }));
    this.drop(h, c, reason);
  }

  /** Forgets the session and closes the connection. */
  private drop(h: Host, c: number, reason: string): void {
    const s = stateOf(h).tcpcl[c];
    delete stateOf(h).tcpcl[c];
    h.end(c);
    if (s.sending) this.up.failed(h, s.next!, s.sending.key, reason);
  }

  private startTransfer(h: Host, c: number, s: TcpclSession): void {
    const t = s.sending;
    if (s.stage !== 'ready' || !t || t.started) return;
    if (t.bytes.length > s.transferMru) { s.sending = null; this.up.failed(h, s.next!, t.key, 'too large for the other node'); return; }
    t.started = true; t.id = s.nextTransfer++; s.lastMs = h.nowMs;
    const size = Math.min(SEGMENT, s.segmentMru), total = new Uint8Array(8);
    new DataView(total.buffer).setBigUint64(0, BigInt(t.bytes.length));
    for (let at = 0; at < t.bytes.length; at += size) {
      const start = at === 0, end = at + size >= t.bytes.length;
      h.write(c, encodeTcpcl({
        kind: 'segment', flags: (start ? SegmentFlag.start : 0) | (end ? SegmentFlag.end : 0), transferId: t.id, data: t.bytes.slice(at, at + size),
        extensions: start && !end ? [{ critical: true, type: TRANSFER_LENGTH_EXTENSION, value: total }] : [],
      }));
    }
  }

  private message(h: Host, c: number, s: TcpclSession, m: TcpclMessage): void {
    const unexpected = (type: number): void => h.write(c, encodeTcpcl({ kind: 'reject', reason: RejectReason.unexpected, rejectedType: type }));
    const init = (): void => h.write(c, encodeTcpcl({ kind: 'sess-init', keepaliveS: 0, segmentMru: MAX_BUNDLE, transferMru: MAX_BUNDLE, nodeId: `ipn:${this.node}.0`, extensions: [] }));
    switch (m.kind) {
      case 'contact':
        s.stage = 'init';
        if (s.outgoing) init(); else h.write(c, CONTACT);
        return;
      case 'sess-init':
        if (s.stage !== 'init') { unexpected(7); return; }
        if (!s.outgoing) init();
        if (s.outgoing && nodeOf(m.nodeId) !== s.next) { this.fail(h, c, `another node answered: ${m.nodeId.slice(0, 100) || 'no name'}`); return; }
        // Section 4.8: no session extension is known here, so a critical one ends the session.
        if (m.extensions.some((x) => x.critical)) { this.fail(h, c, 'critical session extension'); return; }
        if (m.segmentMru < MIN_SEGMENT) { this.fail(h, c, 'segment limit of the other node is too small'); return; }
        s.stage = 'ready'; s.segmentMru = Number(m.segmentMru); s.transferMru = Number(m.transferMru);
        this.startTransfer(h, c, s);
        return;
      case 'segment': this.segment(h, c, s, m, unexpected); return;
      case 'ack': {
        if (m.transferId >= s.nextTransfer) { unexpected(2); return; }
        const t = s.sending;
        if (!t?.started || Number(m.transferId) !== t.id) return;
        if (m.flags & SegmentFlag.end && Number(m.length) === t.bytes.length) { s.sending = null; this.up.done(h, s.next!, t.key); }
        return;
      }
      case 'refuse': {
        if (m.transferId >= s.nextTransfer) { unexpected(3); return; }
        const t = s.sending;
        if (!t?.started || Number(m.transferId) !== t.id) return;
        s.sending = null;
        if (m.reason === RefuseReason.completed) this.up.done(h, s.next!, t.key);
        else this.up.failed(h, s.next!, t.key, `refused with reason ${m.reason}`);
        return;
      }
      case 'sess-term':
        if (!m.reply) h.write(c, encodeTcpcl({ kind: 'sess-term', reply: true, reason: m.reason }));
        this.drop(h, c, 'the other node ended the session');
        return;
      case 'keepalive': case 'reject':
    }
  }

  private segment(h: Host, c: number, s: TcpclSession, m: Extract<TcpclMessage, { kind: 'segment' }>, unexpected: (type: number) => void): void {
    const id = String(m.transferId);
    const refuse = (reason: number): void => {
      s.receiving = null; s.refused = { id, reason };
      h.write(c, encodeTcpcl({ kind: 'refuse', reason, transferId: m.transferId }));
    };
    if (s.stage !== 'ready' && s.stage !== 'ending') { unexpected(1); return; }
    // Section 5.2.4: later segments of a refused transfer are refused too.
    if (s.refused?.id === id) { refuse(s.refused.reason); return; }
    if (m.flags & SegmentFlag.start) {
      if (s.receiving) { unexpected(1); return; }
      if (s.stage === 'ending') { refuse(RefuseReason.sessionTerminating); return; }
      let total: number | null = null;
      for (const x of m.extensions) {
        if (x.type === TRANSFER_LENGTH_EXTENSION && x.value.length === 8) total = Number(new DataView(x.value.buffer, x.value.byteOffset, 8).getBigUint64(0));
        else if (x.critical || x.type === TRANSFER_LENGTH_EXTENSION) { refuse(RefuseReason.extensionFailure); return; }
      }
      s.receiving = { id, parts: [], length: 0, total };
    }
    const r = s.receiving;
    if (r?.id !== id) { unexpected(1); return; }
    r.length += m.data.length;
    if (Math.max(r.length, r.total ?? 0) > MAX_BUNDLE) { refuse(RefuseReason.noResources); return; }
    const end = Boolean(m.flags & SegmentFlag.end);
    // Section 5.2.5.1: the announced length decides.
    if (r.total !== null && (r.length > r.total || (end && r.length < r.total))) { refuse(RefuseReason.notAcceptable); return; }
    if (m.data.length) r.parts.push(m.data);
    if (end) { s.receiving = null; this.up.received(h, join(r.parts), 'tcpcl', s.peer); }
    h.write(c, encodeTcpcl({ kind: 'ack', flags: m.flags, transferId: m.transferId, length: r.length }));
  }
}
