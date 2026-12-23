// TCPCL version 4 sessions, RFC 9174, with TLS when the node has a certificate. A session carries one bundle at a time, from the side that opened it.
import {
  encodeTcpcl, RefuseReason, RejectReason, SegmentFlag, TCPCL_PORT, TcpclDecoder, TermReason, TRANSFER_LENGTH_EXTENSION,
} from '@klgs/bundle-protocol';
import type { TcpclMessage } from '@klgs/bundle-protocol';
import type { Host } from '@klgs/ground-network';
import { BUNDLE_SECURITY_PURPOSE, noteTls, randomFrom, tlsClient, tlsClose, tlsPeer, tlsRead, tlsServer, tlsWrite } from '@klgs/ground-tls';
import type { TlsOptions } from '@klgs/ground-tls';
import { nodeOf } from './integrity';
import { later, MAX_BUNDLE, stateOf } from './state';
import type { Carrier, TcpclSession } from './state';
import type { NodeTls, TlsMode } from './types';

const SEGMENT = 16_384;
/** Most sessions that one address can open. */
const MAX_SESSIONS = 16;
const NOTHING = new Uint8Array(0);
/** A session with smaller segments than this is not worth its messages. */
const MIN_SEGMENT = 64;
const CONTACT = encodeTcpcl({ kind: 'contact', canTls: false }), CONTACT_TLS = encodeTcpcl({ kind: 'contact', canTls: true });

const join = (parts: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

export class TcpclCarrier {
  private readonly options: TlsOptions | null;

  constructor(private readonly node: number, private readonly idleMs: number, private readonly up: Carrier, private readonly tls?: NodeTls) {
    this.options = tls ? { identity: tls.identity, trust: tls.trust, requireClient: true, purpose: BUNDLE_SECURITY_PURPOSE } : null;
  }

  private mode(h: Host): TlsMode { return this.tls ? stateOf(h).tlsMode ?? (this.tls.required === false ? 'optional' : 'required') : 'off'; }
  private contact(h: Host): Uint8Array { return this.mode(h) === 'off' ? CONTACT : CONTACT_TLS; }

  endAll(h: Host, reason: string): void {
    for (const c of Object.keys(stateOf(h).tcpcl)) if (stateOf(h).tcpcl[Number(c)]) this.drop(h, Number(c), reason);
  }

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
    this.write(h, c, this.contact(h));
  }

  data(h: Host, c: number, data: Uint8Array): void {
    const s = stateOf(h).tcpcl[c];
    if (!s) return;
    // A session that is not ready must become so in time, however often the other side sends a byte.
    if (s.stage === 'ready' || s.stage === 'ending') s.lastMs = h.nowMs;
    if (!s.tls) { this.plain(h, c, s, data); return; }
    const r = tlsRead(s.tls, data, this.options!, { nowMs: h.nowMs, random: randomFrom(h) });
    const clean = r.ended?.alert === 'close_notify' && (r.opened || s.stage !== 'tls');
    const why = r.ended && (r.ended.by === 'here' ? `TLS failed: ${r.ended.reason}` : clean ? 'the other node ended the session' : `TLS refused by the other node: ${r.ended.reason}`);
    noteTls(h, s.peer, r.keyLog, r.opened ? 'opened' : undefined);
    if (why && !clean) noteTls(h, s.peer, [], why);
    if (r.send.length) h.write(c, r.send);
    if (r.opened) { s.stage = 'init'; if (s.outgoing) this.init(h, c); }
    for (const d of r.data) if (stateOf(h).tcpcl[c]) this.plain(h, c, s, d);
    if (why && stateOf(h).tcpcl[c]) this.drop(h, c, why);
  }

  /** Writes a message, protected when the session has TLS. */
  private write(h: Host, c: number, data: Uint8Array): void {
    const { tls } = stateOf(h).tcpcl[c];
    // The other side can close TLS in the same bytes as its last message. Then no answer can go out.
    if (tls?.stage !== 'closed') h.write(c, tls ? tlsWrite(tls, data) : data);
  }

  private init(h: Host, c: number): void {
    this.write(h, c, encodeTcpcl({ kind: 'sess-init', keepaliveS: 0, segmentMru: MAX_BUNDLE, transferMru: MAX_BUNDLE, nodeId: `ipn:${this.node}.0`, extensions: [] }));
  }

  /** Data without its protection. */
  private plain(h: Host, c: number, s: TcpclSession, data: Uint8Array): void {
    // A decoder cannot be saved, so each call makes one. After the contact header it gets a copy of that first.
    const decoder = new TcpclDecoder({ maxFieldBytes: MAX_BUNDLE }), greeted = s.stage !== 'contact';
    if (greeted) decoder.push(CONTACT);
    const bytes = join([s.rest, data]);
    const messages = decoder.push(bytes);
    s.rest = bytes.slice(bytes.length - decoder.pending);
    if (messages[0]?.kind === 'contact' && messages[0].canTls && this.mode(h) !== 'off' && bytes.length > CONTACT.length) {
      // Both sides wait here. Somebody on the way can have added this, and it must not count as protected.
      this.drop(h, c, 'data before TLS');
      return;
    }
    for (const m of messages) { if (!stateOf(h).tcpcl[c]) return; this.message(h, c, s, m); }
    if (!decoder.problem || !stateOf(h).tcpcl[c]) return;
    const { problem } = decoder;
    if (problem.reason === 'version' && !s.outgoing) {
      // Section 4.3: the side that accepted says its own version first. The side that opened only closes.
      this.write(h, c, this.contact(h));
      this.write(h, c, encodeTcpcl({ kind: 'sess-term', reply: false, reason: TermReason.versionMismatch }));
    }
    if (problem.reason === 'unknown-type') this.write(h, c, encodeTcpcl({ kind: 'reject', reason: RejectReason.typeUnknown, rejectedType: problem.type }));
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
    stateOf(h).tcpcl[c] = { ...s, tls: null, rest: NOTHING, segmentMru: 0, transferMru: 0, nextTransfer: 0, receiving: null, refused: null, lastMs: h.nowMs };
    later(h, s.outgoing ? this.idleMs : 2 * this.idleMs, 'tcpcl', c);
  }

  private terminate(h: Host, c: number, s: TcpclSession, reason: number): void {
    s.stage = 'ending'; s.lastMs = h.nowMs;
    this.write(h, c, encodeTcpcl({ kind: 'sess-term', reply: false, reason }));
  }

  /** Ends a session that cannot start. */
  private fail(h: Host, c: number, reason: string): void {
    this.write(h, c, encodeTcpcl({ kind: 'sess-term', reply: false, reason: TermReason.contactFailure }));
    this.drop(h, c, reason);
  }

  /** Forgets the session and closes the connection. */
  private drop(h: Host, c: number, reason: string): void {
    const s = stateOf(h).tcpcl[c];
    delete stateOf(h).tcpcl[c];
    if (s.tls && s.tls.stage !== 'closed') h.write(c, tlsClose(s.tls));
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
      this.write(h, c, encodeTcpcl({
        kind: 'segment', flags: (start ? SegmentFlag.start : 0) | (end ? SegmentFlag.end : 0), transferId: t.id, data: t.bytes.slice(at, at + size),
        extensions: start && !end ? [{ critical: true, type: TRANSFER_LENGTH_EXTENSION, value: total }] : [],
      }));
    }
  }

  private message(h: Host, c: number, s: TcpclSession, m: TcpclMessage): void {
    const unexpected = (type: number): void => this.write(h, c, encodeTcpcl({ kind: 'reject', reason: RejectReason.unexpected, rejectedType: type }));
    switch (m.kind) {
      case 'contact':
        if (!s.outgoing) this.write(h, c, this.contact(h));
        if (!m.canTls && this.mode(h) === 'required') {
          noteTls(h, s.peer, [], 'the other node does not offer TLS');
          this.fail(h, c, 'the other node does not offer TLS');
          return;
        }
        if (m.canTls && this.mode(h) !== 'off') {
          // Section 4.4.3: the side that opened the connection is the client.
          s.stage = 'tls';
          if (!s.outgoing) { s.tls = tlsServer(); return; }
          const { state, send } = tlsClient(this.options!, randomFrom(h));
          s.tls = state;
          h.write(c, send);
          return;
        }
        s.stage = 'init';
        if (s.outgoing) this.init(h, c);
        return;
      case 'sess-init':
        if (s.stage !== 'init') { unexpected(7); return; }
        // Section 4.4.4.3: the certificate must have the node id that the other side says.
        if (s.tls && !tlsPeer(s.tls)!.nodeIds.some((x) => nodeOf(x) !== undefined && nodeOf(x) === nodeOf(m.nodeId))) {
          const reason = `the certificate is not for ${m.nodeId.slice(0, 100) || 'a node without a name'}`;
          noteTls(h, s.peer, [], reason);
          this.fail(h, c, reason);
          return;
        }
        if (!s.outgoing) this.init(h, c);
        if (s.outgoing && nodeOf(m.nodeId) !== s.next) { this.fail(h, c, `another node answered: ${m.nodeId.slice(0, 100) || 'no name'}`); return; }
        // Section 4.8: no session extension is known here, so a critical one ends the session.
        if (m.extensions.some((x) => x.critical)) { this.fail(h, c, 'critical session extension'); return; }
        if (m.segmentMru < MIN_SEGMENT) { this.fail(h, c, 'segment limit of the other node is too small'); return; }
        s.stage = 'ready'; s.lastMs = h.nowMs; s.segmentMru = Number(m.segmentMru); s.transferMru = Number(m.transferMru);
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
        if (!m.reply) this.write(h, c, encodeTcpcl({ kind: 'sess-term', reply: true, reason: m.reason }));
        this.drop(h, c, 'the other node ended the session');
        return;
      case 'keepalive': case 'reject':
    }
  }

  private segment(h: Host, c: number, s: TcpclSession, m: Extract<TcpclMessage, { kind: 'segment' }>, unexpected: (type: number) => void): void {
    const id = String(m.transferId);
    const refuse = (reason: number): void => {
      s.receiving = null; s.refused = { id, reason };
      this.write(h, c, encodeTcpcl({ kind: 'refuse', reason, transferId: m.transferId }));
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
    this.write(h, c, encodeTcpcl({ kind: 'ack', flags: m.flags, transferId: m.transferId, length: r.length }));
  }
}
