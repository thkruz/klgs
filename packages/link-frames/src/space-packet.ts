// Space packets, 133.0-B-2 section 4.1.
import { concat, copy } from './bytes';
import { fail, int } from './errors';

export const PRIMARY_HEADER_LENGTH = 6;
export const MIN_PACKET_LENGTH = 7;
export const MAX_PACKET_LENGTH = 65542;
export const IDLE_APID = 0x7ff;
/** Sequence flags, 4.1.3.4.2. */
export const SequenceFlags = { continuation: 0, first: 1, last: 2, unsegmented: 3 } as const;

export interface SpacePacket {
  /** 0 telemetry (reporting), 1 telecommand (requesting). */
  type: 0 | 1;
  secondaryHeader: boolean;
  apid: number;
  sequenceFlags: number;
  /** Sequence count, or the packet name for a telecommand. */
  sequenceCount: number;
  /** The packet data field: secondary header (if any) and user data. */
  data: Uint8Array;
}

export function encodeSpacePacket(p: SpacePacket): Uint8Array {
  int(p.type, 'packet type', 1);
  int(p.apid, 'APID', IDLE_APID);
  int(p.sequenceFlags, 'sequence flags', 3);
  int(p.sequenceCount, 'sequence count', 0x3fff);
  if (p.data.length < 1 || p.data.length > 65536) fail('length', `packet data field of ${p.data.length} octets`);
  // 4.1.3.3.3.4: an idle packet has no secondary header.
  if (p.apid === IDLE_APID && p.secondaryHeader) fail('field', 'an idle packet has no secondary header');
  const out = new Uint8Array(PRIMARY_HEADER_LENGTH + p.data.length);
  const id = (p.type << 12) | (p.secondaryHeader ? 0x800 : 0) | p.apid;
  const control = (p.sequenceFlags << 14) | p.sequenceCount;
  const count = p.data.length - 1;
  out.set([id >> 8, id & 0xff, control >> 8, control & 0xff, count >> 8, count & 0xff]);
  out.set(p.data, PRIMARY_HEADER_LENGTH);
  return out;
}

/** Whole length of the packet that starts here, or undefined while fewer than 6 octets are present. */
export function spacePacketLength(b: Uint8Array, at = 0): number | undefined {
  if (b.length - at < PRIMARY_HEADER_LENGTH) return undefined;
  return ((b[at + 4]! << 8) | b[at + 5]!) + 1 + PRIMARY_HEADER_LENGTH;
}

/** Decode exactly one packet. */
export function decodeSpacePacket(b: Uint8Array): SpacePacket {
  const length = spacePacketLength(b);
  if (length === undefined) fail('truncated', 'shorter than a packet primary header');
  if (b[0]! >> 5 !== 0) fail('version', `packet version number ${b[0]! >> 5}`);
  if (b.length !== length) fail(b.length < length ? 'truncated' : 'length', `packet says ${length} octets, has ${b.length}`);
  const apid = ((b[0]! & 7) << 8) | b[1]!;
  const secondaryHeader = (b[0]! & 8) !== 0;
  if (apid === IDLE_APID && secondaryHeader) fail('field', 'idle packet with a secondary header flag');
  return {
    type: ((b[0]! >> 4) & 1) as 0 | 1, secondaryHeader, apid,
    sequenceFlags: b[2]! >> 6, sequenceCount: ((b[2]! & 0x3f) << 8) | b[3]!,
    data: copy(b, PRIMARY_HEADER_LENGTH),
  };
}

export function isIdlePacket(b: Uint8Array): boolean {
  return b.length >= 2 && (((b[0]! & 7) << 8) | b[1]!) === IDLE_APID;
}

/** An idle packet of `length` octets. The idle pattern is the project's choice (4.1.4.3.4). */
export function encodeIdlePacket(length: number, sequenceCount = 0, pattern = 0x55): Uint8Array {
  int(length, 'idle packet length', MAX_PACKET_LENGTH, MIN_PACKET_LENGTH);
  return encodeSpacePacket({
    type: 0, secondaryHeader: false, apid: IDLE_APID, sequenceFlags: SequenceFlags.unsegmented, sequenceCount,
    data: new Uint8Array(length - PRIMARY_HEADER_LENGTH).fill(pattern),
  });
}

/** Sequence count for each APID, modulo 16384 (4.1.3.4.3). */
export class PacketSequencer {
  private readonly counts = new Map<number, number>();

  constructor(snapshot: Readonly<Record<string, number>> = {}) {
    for (const [apid, n] of Object.entries(snapshot)) this.counts.set(int(Number(apid), 'APID', IDLE_APID), int(n, 'sequence count', 0x3fff));
  }

  /** The count for the next packet of this APID. */
  next(apid: number): number {
    int(apid, 'APID', IDLE_APID);
    const n = this.counts.get(apid) ?? 0;
    this.counts.set(apid, (n + 1) & 0x3fff);
    return n;
  }

  /** A whole packet from an octet string (the packet assembly function, 4.2.2). */
  packet(apid: number, data: Uint8Array, options: { type?: 0 | 1; secondaryHeader?: boolean; sequenceFlags?: number } = {}): Uint8Array {
    const { type = 0, secondaryHeader = false, sequenceFlags = SequenceFlags.unsegmented } = options;
    const fields = { type, secondaryHeader, apid, sequenceFlags, data };
    // Check before counting, so that a refused packet leaves no gap.
    encodeSpacePacket({ ...fields, sequenceCount: 0 });
    return encodeSpacePacket({ ...fields, sequenceCount: this.next(apid) });
  }

  snapshot(): Record<string, number> {
    return Object.fromEntries(this.counts);
  }
}

/** Value of a first header pointer when no packet starts in the data field (132.0 4.1.2.7.6.4). */
export const FHP_NO_PACKET_START = 0x7ff;
/** Value of a first header pointer when the data field holds only idle data (132.0 4.1.2.7.6.5). */
export const FHP_ONLY_IDLE_DATA = 0x7fe;

/**
 * Whole packets out of the octets of one channel, given in pieces.
 * Without a first header pointer the pieces are one stream that starts at a packet boundary.
 * With one (TM data fields) the pointer is trusted over the lengths (132.0 4.3.2.4).
 */
export class PacketExtractor {
  /** Partial packets and unusable runs that were thrown away. */
  dropped = 0;
  private buffer: Uint8Array = new Uint8Array(0);
  private synced: boolean;

  constructor(options: { synced?: boolean; dropped?: number } = {}) {
    this.synced = options.synced ?? true;
    this.dropped = options.dropped ?? 0;
  }

  /** Octets were lost: drop the partial packet and wait for a first header pointer. */
  gap(): void {
    this.drop();
    this.synced = false;
  }

  reset(): void {
    this.buffer = new Uint8Array(0);
    this.synced = true;
  }

  push(data: Uint8Array, firstHeaderPointer?: number): Uint8Array[] {
    const out: Uint8Array[] = [];
    if (firstHeaderPointer === undefined) {
      if (this.synced) this.take(data, out);
      return out;
    }
    // Idle data may come in the middle of a split packet (132.0 4.1.4.6, note 3), so keep the partial.
    if (firstHeaderPointer === FHP_ONLY_IDLE_DATA) return out;
    if (firstHeaderPointer === FHP_NO_PACKET_START) {
      if (this.synced && this.buffer.length) {
        const all = concat([this.buffer, data]);
        const length = spacePacketLength(all);
        // A packet that ends before the field does would be followed by a packet start: the pointer disagrees.
        if (length !== undefined && length < all.length) this.gap();
        else this.take(data, out);
      }
      return out;
    }
    if (firstHeaderPointer >= data.length) {
      this.gap();
      return out;
    }
    if (this.synced && this.buffer.length) {
      const all = concat([this.buffer, data.subarray(0, firstHeaderPointer)]);
      if (spacePacketLength(all) === all.length && all[0]! >> 5 === 0) out.push(all);
      else this.dropped++;
    }
    this.buffer = new Uint8Array(0);
    this.synced = true;
    this.take(data.subarray(firstHeaderPointer), out);
    return out;
  }

  private drop(): void {
    if (this.buffer.length) this.dropped++;
    this.buffer = new Uint8Array(0);
  }

  private take(data: Uint8Array, out: Uint8Array[]): void {
    const all = concat([this.buffer, data]);
    let at = 0;
    while (at < all.length) {
      // Only packet version 1 (binary 000) has a length this code can read.
      if (all[at]! >> 5 !== 0) {
        this.buffer = all.subarray(at);
        this.gap();
        return;
      }
      const length = spacePacketLength(all, at);
      if (length === undefined || at + length > all.length) break;
      out.push(copy(all, at, at + length));
      at += length;
    }
    this.buffer = copy(all, at);
  }
}
