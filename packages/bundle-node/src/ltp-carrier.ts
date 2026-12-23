// LTP over UDP, RFC 5326 and RFC 7122. Each bundle is one block, all of it red.
import {
  acknowledgeReport, BlockReceiver, CancelReason, decodeLtp, encodeLtp, LTP_BUNDLE_SERVICE, LTP_UDP_PORT, resendMissing, splitBlock, WireError,
} from '@klgs/bundle-protocol';
import type { DataSegment, LtpSegment, ReportSegment, SessionId } from '@klgs/bundle-protocol';
import type { Address, Host } from '@klgs/ground-network';
import { later, MAX_BUNDLE, stateOf } from './state';
import type { Carrier, LtpReceiver, LtpSender } from './state';

/** Leaves room for the headers in one Ethernet frame. */
const SEGMENT = 1400;
const MAX_TRIES = 5;
/** A session with more reports than this does not get better. */
const MAX_REPORTS = 50;
/** A receiver stays this long after its last segment, to answer a repeated checkpoint. */
const RECEIVER_MS = 120_000;

export class LtpCarrier {
  /** Receivers that were rebuilt from their segments. Never the only copy. */
  private readonly live = new WeakMap<LtpReceiver, BlockReceiver>();

  constructor(private readonly node: number, private readonly timeoutMs: number, private readonly machineOf: (next: number) => string, private readonly up: Carrier) {}

  send(h: Host, next: number, key: string, block: Uint8Array): void {
    const state = stateOf(h), number = state.ltpNumber++, checkpoint = 1 + Math.floor(h.random() * 16_383);
    const segments = splitBlock(block, { session: this.session(number), maxData: SEGMENT, firstCheckpoint: checkpoint });
    const s: LtpSender = { next, key, block, checkpoint, last: new Uint8Array(0), reports: [], claimed: [], tries: 0, timer: 0 };
    state.ltpSend[number] = s;
    this.transmit(h, number, s, segments);
  }

  datagram(h: Host, from: Address, data: Uint8Array): void {
    let segment: LtpSegment;
    try { segment = decodeLtp(data); } catch (e) { if (e instanceof WireError) return; throw e; }
    const reply = (s: LtpSegment): void => h.sendTo(from.ip, LTP_UDP_PORT, encodeLtp(s), LTP_UDP_PORT);
    if (segment.kind === 'data' || (segment.kind === 'cancel' && segment.by === 'sender')) { this.receive(h, from.ip, segment, reply); return; }
    if (segment.kind === 'report') reply(acknowledgeReport(segment));
    if (segment.kind === 'cancel') reply({ kind: 'cancel-ack', session: segment.session, by: 'receiver' });
    if (BigInt(segment.session.engine) !== BigInt(this.node)) return;
    const number = Number(segment.session.number), s = stateOf(h).ltpSend[number];
    if (!s) return;
    if (segment.kind === 'report') this.report(h, number, s, segment);
    if (segment.kind === 'cancel') { delete stateOf(h).ltpSend[number]; this.up.failed(h, s.next, s.key, `canceled by the receiver with reason ${segment.reason}`); }
  }

  /** `value` is the session number and the number of the timer. */
  sendTimer(h: Host, value: string): void {
    const [number, timer] = value.split(' ').map(Number), s = stateOf(h).ltpSend[number];
    if (s?.timer !== timer) return;
    if (++s.tries > MAX_TRIES) { this.cancel(h, number, s, 'no answer'); return; }
    h.sendTo(this.machineOf(s.next), LTP_UDP_PORT, s.last, LTP_UDP_PORT);
    this.wait(h, number, s);
  }

  receiveTimer(h: Host, key: string): void {
    const r = stateOf(h).ltpReceive[key];
    if (!r) return;
    const quiet = h.nowMs - r.lastMs;
    if (quiet < RECEIVER_MS) later(h, RECEIVER_MS - quiet, 'ltp-receive', key); else delete stateOf(h).ltpReceive[key];
  }

  private session(number: number): SessionId { return { engine: this.node, number }; }

  private wait(h: Host, number: number, s: LtpSender): void { later(h, this.timeoutMs, 'ltp-send', `${number} ${++s.timer}`); }

  private transmit(h: Host, number: number, s: LtpSender, segments: DataSegment[]): void {
    for (const x of segments) { s.last = encodeLtp(x); h.sendTo(this.machineOf(s.next), LTP_UDP_PORT, s.last, LTP_UDP_PORT); }
    this.wait(h, number, s);
  }

  private cancel(h: Host, number: number, s: LtpSender, reason: string): void {
    delete stateOf(h).ltpSend[number];
    h.sendTo(this.machineOf(s.next), LTP_UDP_PORT, encodeLtp({ kind: 'cancel', session: this.session(number), by: 'sender', reason: CancelReason.retransmissionLimit }), LTP_UDP_PORT);
    this.up.failed(h, s.next, s.key, reason);
  }

  private report(h: Host, number: number, s: LtpSender, r: ReportSegment): void {
    // Only an answer to a checkpoint of this session counts, and only once.
    if (s.reports.includes(r.serial) || r.checkpoint > s.checkpoint || r.upper > s.block.length) return;
    s.reports.push(r.serial);
    // RFC 5326 section 6.12: all reports together must claim the whole block. One report can be about a part of it.
    const claimed: [number, number][] = [];
    const claims = r.claims.map((x): [number, number] => [r.lower + x.offset, r.lower + x.offset + x.length]);
    for (const [start, end] of [...s.claimed, ...claims].sort((a, b) => a[0] - b[0])) {
      const last = claimed.at(-1);
      if (last && start <= last[1]) last[1] = Math.max(last[1], end); else claimed.push([start, end]);
    }
    s.claimed = claimed;
    if (claimed.length === 1 && claimed[0][0] === 0 && claimed[0][1] >= s.block.length) { delete stateOf(h).ltpSend[number]; this.up.done(h, s.next, s.key); return; }
    if (s.reports.length > MAX_REPORTS) { this.cancel(h, number, s, 'too many reports'); return; }
    const missing = resendMissing(s.block, r, { session: this.session(number), maxData: SEGMENT, checkpoint: s.checkpoint + 1 });
    // Nothing is missing in this part. The checkpoint that is out still brings a report about the rest.
    if (!missing.length) return;
    s.checkpoint++; s.tries = 0;
    this.transmit(h, number, s, missing);
  }

  private receive(h: Host, ip: string, segment: LtpSegment, reply: (s: LtpSegment) => void): void {
    const all = stateOf(h).ltpReceive, key = `${ip} ${segment.session.engine} ${segment.session.number}`;
    if (segment.kind === 'cancel') { delete all[key]; reply({ kind: 'cancel-ack', session: segment.session, by: 'sender' }); return; }
    if (segment.kind !== 'data' || segment.offset + segment.data.length > MAX_BUNDLE) return;
    if (segment.service !== LTP_BUNDLE_SERVICE) { reply({ kind: 'cancel', session: segment.session, by: 'receiver', reason: CancelReason.unreachable }); return; }
    let r = all[key];
    if (!r) {
      const firstReport = 1 + Math.floor(h.random() * 16_383);
      r = all[key] = { segments: [], firstReport, nextReport: firstReport, done: false, lastMs: h.nowMs };
      later(h, RECEIVER_MS, 'ltp-receive', key);
    }
    const receiver = this.rebuild(r, segment.session), result = receiver.add(segment);
    r.lastMs = h.nowMs;
    const fresh = result.reply?.kind === 'report' && result.reply.serial >= r.nextReport;
    if (fresh) r.nextReport++;
    if (result.status === 'added' || fresh) r.segments.push(encodeLtp(segment));
    if (result.reply) reply(result.reply);
    if (result.status === 'miscolored') { delete all[key]; return; }
    const block = r.done ? undefined : receiver.redPart();
    if (block) { r.done = true; this.up.received(h, block, 'ltp', ip); }
  }

  private rebuild(r: LtpReceiver, session: SessionId): BlockReceiver {
    let receiver = this.live.get(r);
    if (!receiver) {
      receiver = new BlockReceiver(session, r.firstReport);
      for (const s of r.segments) receiver.add(decodeLtp(s));
      this.live.set(r, receiver);
    }
    return receiver;
  }
}
