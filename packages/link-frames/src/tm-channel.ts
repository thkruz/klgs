// Sending and receiving ends of one TM master channel, 132.0-B-3 sections 4.2, 4.3, 6.4 and 6.5.
import { concat, copy } from './bytes';
import { appendCrc16 } from './crc';
import { LinkFrameError, fail, int } from './errors';
import type { LinkFrameErrorCode } from './errors';
import { OidSequence } from './oid';
import { FHP_NO_PACKET_START, FHP_ONLY_IDLE_DATA, MIN_PACKET_LENGTH, PacketExtractor, decodeSpacePacket, encodeIdlePacket, isIdlePacket } from './space-packet';
import { TM_PRIMARY_HEADER_LENGTH, decodeTmFrame, encodeTmFrame } from './tm-frame';
import type { SecurityLengths, TmFrame, TmFrameFields } from './tm-frame';

export interface TmChannelConfig {
  scid: number;
  frameLength: number;
  fecf: boolean;
  security?: Readonly<Partial<Record<number, SecurityLengths>>>;
}

export interface TmSenderConfig extends TmChannelConfig {
  /** Virtual channel of only-idle-data frames. It may not use SDLS (6.4.6.2). */
  idleVc: number;
  /** Supplies the operational control field of each frame. Absent: no frame has one. */
  ocf?: (vc: number) => Uint8Array;
  /** Length of the secondary header data field on every channel. Needs `secondaryHeader`. */
  secondaryHeaderLength?: number;
  secondaryHeader?: (vc: number) => Uint8Array;
  /**
   * SDLS ApplySecurity (6.4.3.3): the whole frame without the error control field, with empty security fields.
   * Returns a frame of the same length. Called only for channels with `security`.
   */
  protect?: (frameWithoutFecf: Uint8Array, vc: number) => Uint8Array;
  idlePattern?: number;
}

export interface TmSenderSnapshot {
  mcCount: number;
  vcCounts: Record<string, number>;
  idleCount: number;
  oid: number;
}

interface Chunk { bytes: Uint8Array; used: number; idle: boolean }

export class TmSender {
  private mcCount: number;
  private readonly vcCounts = new Map<number, number>();
  private idleCount: number;
  private oid: OidSequence;
  private readonly queues = new Map<number, Chunk[]>();

  /** Waiting packets are not part of a snapshot: they are dropped with the transmitter. */
  constructor(private readonly config: TmSenderConfig, snapshot?: TmSenderSnapshot) {
    int(config.scid, 'spacecraft ID', 1023);
    int(config.idleVc, 'idle virtual channel', 7);
    if (config.security?.[config.idleVc]) fail('field', 'the only-idle-data channel may not use SDLS');
    if (Object.keys(config.security ?? {}).length && !config.protect) fail('field', 'security lengths without a protect function');
    if (config.secondaryHeaderLength !== undefined) {
      int(config.secondaryHeaderLength, 'secondary header data length', 63, 1);
      if (!config.secondaryHeader) fail('field', 'secondary header length without a supplier');
    }
    for (let vc = 0; vc < 8; vc++) int(this.dataFieldLength(vc), 'data field length', 2046, MIN_PACKET_LENGTH);
    this.mcCount = snapshot?.mcCount ?? 0;
    this.idleCount = snapshot?.idleCount ?? 0;
    this.oid = new OidSequence(snapshot?.oid);
    for (const [vc, n] of Object.entries(snapshot?.vcCounts ?? {})) this.vcCounts.set(Number(vc), n);
  }

  dataFieldLength(vc: number): number {
    const { frameLength, fecf, ocf, security, secondaryHeaderLength } = this.config;
    const s = security?.[vc];
    return frameLength - TM_PRIMARY_HEADER_LENGTH - (secondaryHeaderLength ? secondaryHeaderLength + 1 : 0)
      - (s ? s.headerLength + s.trailerLength : 0) - (ocf ? 4 : 0) - (fecf ? 2 : 0);
  }

  /** Queue one whole space packet. Frames come out of `frames` or `flush`. */
  push(vc: number, packet: Uint8Array): void {
    int(vc, 'virtual channel', 7);
    decodeSpacePacket(packet);
    this.queue(vc).push({ bytes: copy(packet), used: 0, idle: false });
  }

  /** Octets of real packets waiting on a channel. The rest of a spilled idle packet does not count. */
  pending(vc: number): number {
    return this.queue(vc).reduce((n, c) => n + (c.idle ? 0 : c.bytes.length - c.used), 0);
  }

  /** The full frames that the queue fills, in the order to send them. */
  frames(vc: number): Uint8Array[] {
    const out: Uint8Array[] = [];
    const capacity = this.dataFieldLength(vc);
    while (this.queued(vc) >= capacity) out.push(this.emit(vc, capacity));
    return out;
  }

  /**
   * All waiting packets, the last frame filled with an idle packet. Where less than 7 octets are left,
   * the idle packet goes on at the start of the
   * channel's next frame, which is not sent until real packets fill or flush it (4.2.2.5, note).
   */
  flush(vc: number): Uint8Array[] {
    if (!this.pending(vc)) return [];
    const out = this.frames(vc);
    if (!this.pending(vc)) return out;
    const room = this.dataFieldLength(vc) - this.queued(vc);
    const idle = encodeIdlePacket(Math.max(room, MIN_PACKET_LENGTH), this.idleCount, this.config.idlePattern);
    this.idleCount = (this.idleCount + 1) & 0x3fff;
    this.queue(vc).push({ bytes: idle, used: 0, idle: true });
    return [...out, ...this.frames(vc)];
  }

  /** An only-idle-data frame (4.1.4.6). */
  idleFrame(): Uint8Array {
    const vc = this.config.idleVc;
    // A copy of the generator, kept only when the frame was built.
    const oid = new OidSequence(this.oid.snapshot());
    const frame = this.build(vc, FHP_ONLY_IDLE_DATA, oid.next(this.dataFieldLength(vc)));
    this.oid = oid;
    return frame;
  }

  /** Drop waiting packets and parts of packets, on one channel or all. */
  drop(vc?: number): void {
    if (vc === undefined) this.queues.clear();
    else this.queues.delete(vc);
  }

  snapshot(): TmSenderSnapshot {
    return { mcCount: this.mcCount, vcCounts: Object.fromEntries(this.vcCounts), idleCount: this.idleCount, oid: this.oid.snapshot() };
  }

  private queue(vc: number): Chunk[] {
    let q = this.queues.get(vc);
    if (!q) this.queues.set(vc, (q = []));
    return q;
  }

  private queued(vc: number): number {
    return this.queue(vc).reduce((n, c) => n + c.bytes.length - c.used, 0);
  }

  private emit(vc: number, capacity: number): Uint8Array {
    const q = this.queue(vc);
    const parts: Uint8Array[] = [];
    let at = 0;
    let taken = 0;
    let lastUsed = 0;
    let pointer = FHP_NO_PACKET_START;
    for (const c of q) {
      if (at === capacity) break;
      const n = Math.min(capacity - at, c.bytes.length - c.used);
      if (c.used === 0 && pointer === FHP_NO_PACKET_START) pointer = at;
      parts.push(c.bytes.subarray(c.used, c.used + n));
      at += n;
      if (c.used + n === c.bytes.length) taken++;
      else lastUsed = c.used + n;
    }
    // The queue changes only after the frame is built, so a failing hook loses nothing.
    const frame = this.build(vc, pointer, concat(parts));
    q.splice(0, taken);
    if (lastUsed) q[0]!.used = lastUsed;
    return frame;
  }

  private build(vc: number, firstHeaderPointer: number, data: Uint8Array): Uint8Array {
    const { scid, fecf, ocf, security, protect, secondaryHeader, secondaryHeaderLength } = this.config;
    const vcCount = this.vcCounts.get(vc) ?? 0;
    const s = security?.[vc];
    const fields: TmFrameFields = { scid, vcid: vc, mcCount: this.mcCount, vcCount, firstHeaderPointer, data };
    if (secondaryHeaderLength) {
      fields.secondaryHeader = secondaryHeader!(vc);
      if (fields.secondaryHeader.length !== secondaryHeaderLength) fail('length', 'secondary header length');
    }
    if (s) {
      fields.securityHeader = new Uint8Array(s.headerLength);
      fields.securityTrailer = new Uint8Array(s.trailerLength);
    }
    if (ocf) fields.ocf = ocf(vc);
    let frame = encodeTmFrame(fields, { fecf: false });
    if (s) {
      const secured = protect!(frame, vc);
      if (secured.length !== frame.length) fail('length', 'protect changed the frame length');
      frame = secured;
    }
    this.mcCount = (this.mcCount + 1) & 0xff;
    this.vcCounts.set(vc, (vcCount + 1) & 0xff);
    return fecf ? appendCrc16(frame) : new Uint8Array(frame);
  }
}

export interface TmReceiverConfig extends TmChannelConfig {
  /**
   * SDLS ProcessSecurity: the received frame without the error control field. Returns a frame of the same
   * length with the data field in clear, or null (or throws) to have the frame discarded (6.5.2.2.2).
   */
  unprotect?: (frameWithoutFecf: Uint8Array, vc: number) => Uint8Array | null;
  /** The operational control field of each accepted frame. */
  onOcf?: (ocf: Uint8Array, vc: number) => void;
}

export interface TmChannelCounters {
  vc: number;
  frames: number;
  /** Only-idle-data frames. */
  idle: number;
  /** Frames missing by the virtual channel count (modulo 256). */
  gaps: number;
  lastCount: number | null;
  packets: number;
  idlePackets: number;
  securityErrors: number;
  /** Partial packets thrown away. */
  dropped: number;
}

export interface TmReceiverSnapshot {
  frames: number;
  /** Frames missing by the master channel count. */
  lost: number;
  crcErrors: number;
  /** Frames refused for another reason. */
  rejected: number;
  lastCount: number | null;
  channels: TmChannelCounters[];
}

export type TmReception =
  | { ok: true; frame: TmFrame; packets: Uint8Array[]; lost: number }
  | { ok: false; reason: LinkFrameErrorCode | 'security'; vcid?: number };

export class TmReceiver {
  private totals: Omit<TmReceiverSnapshot, 'channels'>;
  private readonly channels = new Map<number, { counters: TmChannelCounters; extractor: PacketExtractor }>();

  /** A restored receiver keeps the counts and waits for a first header pointer on every channel. */
  constructor(private readonly config: TmReceiverConfig, snapshot?: TmReceiverSnapshot) {
    if (Object.keys(config.security ?? {}).length && !config.unprotect) fail('field', 'security lengths without an unprotect function');
    const { channels = [], ...totals } = snapshot ?? {};
    this.totals = { frames: 0, lost: 0, crcErrors: 0, rejected: 0, lastCount: null, ...totals };
    for (const c of channels) this.channels.set(c.vc, { counters: { ...c }, extractor: new PacketExtractor({ synced: false, dropped: c.dropped }) });
  }

  receive(bytes: Uint8Array): TmReception {
    const { config, totals } = this;
    let frame: TmFrame;
    try {
      frame = decodeTmFrame(bytes, config);
      if (frame.scid !== config.scid) fail('scid', 'another spacecraft');
    } catch (e) {
      if (!(e instanceof LinkFrameError)) throw e;
      if (e.code === 'crc') totals.crcErrors++;
      else totals.rejected++;
      return { ok: false, reason: e.code };
    }
    const vc = frame.vcid;
    const channel = this.channel(vc);
    const counters = channel.counters;
    totals.frames++;
    if (totals.lastCount !== null) totals.lost += (frame.mcCount - totals.lastCount - 1) & 0xff;
    totals.lastCount = frame.mcCount;
    counters.frames++;
    const lost = counters.lastCount === null ? 0 : (frame.vcCount - counters.lastCount - 1) & 0xff;
    counters.lastCount = frame.vcCount;
    if (lost) {
      counters.gaps += lost;
      channel.extractor.gap();
    }
    if (config.security?.[vc]) {
      const clear = this.open(bytes, vc);
      if (!clear) {
        counters.securityErrors++;
        channel.extractor.gap();
        counters.dropped = channel.extractor.dropped;
        return { ok: false, reason: 'security', vcid: vc };
      }
      frame = clear;
    }
    if (frame.ocf) config.onOcf?.(frame.ocf, vc);
    const packets: Uint8Array[] = [];
    if (frame.firstHeaderPointer === FHP_ONLY_IDLE_DATA && !frame.syncFlag) counters.idle++;
    // VCA_SDUs (sync flag 1) are left in `frame.data` for the caller.
    if (!frame.syncFlag) {
      for (const p of channel.extractor.push(frame.data, frame.firstHeaderPointer)) {
        if (isIdlePacket(p)) counters.idlePackets++;
        else packets.push(p);
      }
    }
    counters.packets += packets.length;
    counters.dropped = channel.extractor.dropped;
    return { ok: true, frame, packets, lost };
  }

  snapshot(): TmReceiverSnapshot {
    return { ...this.totals, channels: [...this.channels.values()].map((c) => ({ ...c.counters })).sort((a, b) => a.vc - b.vc) };
  }

  private open(bytes: Uint8Array, vc: number): TmFrame | null {
    const body = copy(bytes, 0, bytes.length - (this.config.fecf ? 2 : 0));
    try {
      const clear = this.config.unprotect!(body, vc);
      if (!clear || clear.length !== body.length) return null;
      return decodeTmFrame(clear, { ...this.config, fecf: false, frameLength: clear.length });
    } catch {
      return null;
    }
  }

  private channel(vc: number) {
    let c = this.channels.get(vc);
    if (!c) {
      c = {
        counters: { vc, frames: 0, idle: 0, gaps: 0, lastCount: null, packets: 0, idlePackets: 0, securityErrors: 0, dropped: 0 },
        extractor: new PacketExtractor({ synced: false }),
      };
      this.channels.set(vc, c);
    }
    return c;
  }
}
