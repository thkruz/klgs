import { createHash } from 'node:crypto';
import type { Endpoint } from './ipv4';
import type { CapturePacket } from './pcapng-format';
import { TCP_FLAG, tcpFrame } from './tcp';

export type Side = 'client' | 'server';

export interface TcpWrite {
  timeNs: bigint;
  from: Side;
  data: Uint8Array;
  /** Indexes of segments of this write that are lost after the capture point and sent again. */
  lostSegments?: number[];
}

export interface TcpConversationOptions {
  /** `isn` is the initial sequence number. By default it follows from the addresses, ports and open time. */
  client: Endpoint & { isn?: number };
  server: Endpoint & { isn?: number };
  /** Time of the first SYN. The connection is open two `replyNs` later. */
  openNs: bigint;
  /** Application data. Each side sends its own writes in time order. */
  writes: TcpWrite[];
  /** Orderly close. Left out, the connection stays open. Data still in transit is delivered first. */
  close?: { timeNs: bigint; from: Side };
  /** Most data bytes in one segment. Default 1460. */
  mss?: number;
  /** Bytes a side may have unacknowledged. Default 64240. */
  window?: number;
  /** Time from a segment to the answer of the other side. Default 1 ms. */
  replyNs?: bigint;
  /** Time between segments sent back to back. Default 10 microseconds. */
  segmentGapNs?: bigint;
  /** Time from a lost segment to its retransmission. Default 200 ms. */
  retransmitNs?: bigint;
}

export interface TcpPacket extends CapturePacket {
  from: Side;
  /** True on the second copy of a segment. */
  retransmission: boolean;
}

interface Segment { readyNs: bigint; data: Uint8Array; push: boolean; lost: boolean }

/** One side of the connection. Sequence positions count from the initial sequence number and do not wrap. */
interface Peer {
  side: Side;
  end: Endpoint;
  isn: number;
  sent: number;
  acked: number;
  received: number;
  lastAckSent: number;
  early: Map<number, number>;
  queue: Segment[];
  freeNs: bigint;
  sending: boolean;
  ackPlanned: boolean;
  ipId: number;
}

function defaultIsn(o: TcpConversationOptions, side: Side): number {
  const key = `${side} ${o.client.ip}:${o.client.port} ${o.server.ip}:${o.server.port} ${o.openNs}`;
  return createHash('sha256').update(key).digest().readUInt32BE(0);
}

const later = (a: bigint, b: bigint): bigint => (a > b ? a : b);

class Conversation {
  readonly packets: TcpPacket[] = [];
  readonly client: Peer;
  readonly server: Peer;
  readonly replyNs: bigint;
  private readonly plan: { timeNs: bigint; run: () => void }[] = [];
  private now: bigint;
  private readonly mss: number;
  private readonly window: number;
  private readonly gapNs: bigint;
  private readonly retransmitNs: bigint;

  constructor(o: TcpConversationOptions) {
    this.client = this.peer(o, 'client');
    this.server = this.peer(o, 'server');
    this.now = o.openNs;
    this.mss = o.mss ?? 1460;
    this.window = o.window ?? 64240;
    this.replyNs = o.replyNs ?? 1_000_000n;
    this.gapNs = o.segmentGapNs ?? 10_000n;
    this.retransmitNs = o.retransmitNs ?? 200_000_000n;
    if (!Number.isInteger(this.mss) || this.mss < 1 || this.mss > 65495) throw new RangeError('mss must be from 1 to 65495');
    if (!Number.isInteger(this.window) || this.window < this.mss || this.window > 65535) throw new RangeError('window must be from mss to 65535');
    if (this.replyNs < 0n || this.gapNs < 0n || this.retransmitNs < 0n) throw new RangeError('delays cannot be negative');
  }

  private peer(o: TcpConversationOptions, side: Side): Peer {
    return {
      side, end: o[side], isn: o[side].isn ?? defaultIsn(o, side), sent: 0, acked: 0, received: 0, lastAckSent: 0,
      early: new Map(), queue: [], freeNs: 0n, sending: false, ackPlanned: false, ipId: 1,
    };
  }

  other(p: Peer): Peer { return p === this.client ? this.server : this.client; }

  /** Adds a packet that starts at the given stream position and acknowledges all that `p` has received. */
  emit(p: Peer, flags: number, position: number, payload?: Uint8Array, retransmission = false): void {
    const peer = this.other(p);
    const syn = (flags & TCP_FLAG.SYN) !== 0;
    const ack = flags & TCP_FLAG.ACK ? (peer.isn + p.received) % 2 ** 32 : 0;
    const data = tcpFrame({
      source: p.end, destination: peer.end, seq: (p.isn + position) % 2 ** 32, ack, flags, payload,
      window: this.window, mss: syn ? this.mss : undefined, ipId: p.ipId,
    });
    p.ipId = (p.ipId + 1) % 0x10000;
    this.packets.push({ timeNs: this.now, data, from: p.side, retransmission });
    if (flags & TCP_FLAG.ACK) { p.lastAckSent = p.received; peer.acked = p.received; }
  }

  /** Emits a SYN or FIN, which takes one sequence number and always arrives. */
  control(p: Peer, flags: number, timeNs: bigint): void {
    this.now = timeNs;
    this.emit(p, flags, p.sent);
    p.sent += 1;
    this.other(p).received += 1;
  }

  acknowledge(p: Peer, timeNs: bigint): void {
    this.now = timeNs;
    this.emit(p, TCP_FLAG.ACK, p.sent);
  }

  get nowNs(): bigint { return this.now; }

  write(w: TcpWrite): void {
    const count = Math.ceil(w.data.length / this.mss);
    for (const i of w.lostSegments ?? []) if (!Number.isInteger(i) || i < 0 || i >= count) throw new RangeError(`segment ${i} does not exist, the write has ${count}`);
    const p = this[w.from];
    for (let i = 0; i < count; i++) {
      const data = w.data.subarray(i * this.mss, (i + 1) * this.mss);
      p.queue.push({ readyNs: w.timeNs, data, push: i === count - 1, lost: w.lostSegments?.includes(i) ?? false });
    }
  }

  /** Runs until all queued data is delivered and acknowledged. */
  run(): void {
    this.pump(this.client);
    this.pump(this.server);
    for (let next = this.plan.shift(); next; next = this.plan.shift()) { this.now = next.timeNs; next.run(); }
  }

  private at(timeNs: bigint, run: () => void): void {
    let i = this.plan.length;
    while (i > 0 && this.plan[i - 1].timeNs > timeNs) i--;
    this.plan.splice(i, 0, { timeNs, run });
  }

  /** Plans the next segment when the window has room. An acknowledgment calls this again. */
  private pump(p: Peer): void {
    const next = p.queue[0];
    if (!next || p.sending || p.sent - p.acked + next.data.length > this.window) return;
    p.sending = true;
    this.at(later(this.now, later(next.readyNs, p.freeNs)), () => {
      p.queue.shift();
      p.sending = false;
      p.freeNs = this.now + this.gapNs;
      this.send(p, next);
      this.pump(p);
      this.pump(this.other(p));
    });
  }

  private send(p: Peer, s: Segment): void {
    const start = p.sent;
    const flags = TCP_FLAG.ACK | (s.push ? TCP_FLAG.PSH : 0);
    this.emit(p, flags, start, s.data);
    p.sent += s.data.length;
    if (!s.lost) { this.deliver(this.other(p), start, p.sent); return; }
    this.at(this.now + this.retransmitNs, () => {
      this.emit(p, flags, start, s.data, true);
      this.deliver(this.other(p), start, start + s.data.length);
      this.pump(this.other(p));
    });
  }

  private deliver(p: Peer, start: number, end: number): void {
    const inOrder = start === p.received;
    p.early.set(start, end);
    for (let to = p.early.get(p.received); to !== undefined; to = p.early.get(p.received)) { p.early.delete(p.received); p.received = to; }
    // Data after a gap is answered at once with a duplicate acknowledgment (RFC 5681 section 4.2).
    if (!inOrder) this.at(this.now + this.replyNs, () => this.emit(p, TCP_FLAG.ACK, p.sent));
    else if (!p.ackPlanned) {
      p.ackPlanned = true;
      this.at(this.now + this.replyNs, () => {
        p.ackPlanned = false;
        if (p.lastAckSent < p.received) this.emit(p, TCP_FLAG.ACK, p.sent);
        this.pump(this.other(p));
      });
    }
  }
}

/**
 * Builds the packets of one TCP connection, in time order: handshake, data, acknowledgments, retransmissions and close.
 * The capture point sees every segment. A write that has to wait for the window or for earlier data goes out later than its time.
 */
export function tcpConversation(o: TcpConversationOptions): TcpPacket[] {
  const c = new Conversation(o);
  c.control(c.client, TCP_FLAG.SYN, o.openNs);
  c.control(c.server, TCP_FLAG.SYN | TCP_FLAG.ACK, o.openNs + c.replyNs);
  c.acknowledge(c.client, c.nowNs + c.replyNs);

  const writes = [...o.writes].sort((a, b) => (a.timeNs < b.timeNs ? -1 : a.timeNs > b.timeNs ? 1 : 0));
  for (const w of writes) {
    if (w.timeNs < c.nowNs) throw new RangeError(`write at ${w.timeNs} is before the connection opens at ${c.nowNs}`);
    if (o.close && w.timeNs > o.close.timeNs) throw new RangeError(`write at ${w.timeNs} is after the close at ${o.close.timeNs}`);
    c.write(w);
  }
  c.run();

  if (o.close) {
    const closer = c[o.close.from];
    const peer = c.other(closer);
    c.control(closer, TCP_FLAG.FIN | TCP_FLAG.ACK, later(o.close.timeNs, c.nowNs));
    c.control(peer, TCP_FLAG.FIN | TCP_FLAG.ACK, c.nowNs + c.replyNs);
    c.acknowledge(closer, c.nowNs + c.replyNs);
  }
  return c.packets;
}
