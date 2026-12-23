// Segmentation and reassembly over MAPs, 232.0-B-4 sections 4.3.1, 4.3.2, 4.4.1 and 4.4.2.
import { concat, copy } from './bytes';
import { int } from './errors';
import { spacePacketLength } from './space-packet';
import type { SegmentHeader } from './tc-frame';

export interface Segment {
  segmentHeader: SegmentHeader;
  data: Uint8Array;
}

/** Portions of one packet or MAP_SDU each. Blocking of several packets into one segment is not done. */
export class TcSegmenter {
  private readonly max: number;

  /** `maxData` is the user data of one segment: the frame less its header, segment header, security fields and FECF. */
  constructor(options: { maxData: number }) {
    this.max = int(options.maxData, 'segment data length', 1018, 1);
  }

  segment(unit: Uint8Array, mapId: number): Segment[] {
    int(mapId, 'MAP ID', 63);
    int(unit.length, 'service data unit length', Number.MAX_SAFE_INTEGER, 1);
    const count = Math.ceil(unit.length / this.max);
    return Array.from({ length: count }, (_, i) => ({
      // 3 unsegmented, 1 first, 0 continuing, 2 last.
      segmentHeader: { sequenceFlags: count === 1 ? 3 : i === 0 ? 1 : i === count - 1 ? 2 : 0, mapId },
      data: copy(unit, i * this.max, Math.min(unit.length, (i + 1) * this.max)),
    }));
  }
}

export interface TcReassemblerConfig {
  maxLength: number;
  /** 'packets' (default) checks space packet lengths; 'sdu' passes MAP_SDUs through (MAP access). */
  content?: (vcid: number, mapId: number) => 'packets' | 'sdu';
}

export interface TcReassemblerSnapshot {
  dropped: number;
  /** Partial units by "vcid.mapId". */
  partial: Record<string, number[]>;
}

export class TcReassembler {
  /** Portions and units that could not be used. */
  dropped: number;
  private readonly partial = new Map<string, Uint8Array>();

  constructor(private readonly config: TcReassemblerConfig, snapshot?: TcReassemblerSnapshot) {
    this.dropped = snapshot?.dropped ?? 0;
    for (const [k, v] of Object.entries(snapshot?.partial ?? {})) this.partial.set(k, Uint8Array.from(v));
  }

  /** The user data of one accepted segment. Returns the packets (or the MAP_SDU) that it completes. */
  push(vcid: number, header: SegmentHeader, data: Uint8Array): Uint8Array[] {
    const key = `${vcid}.${header.mapId}`;
    const flags = header.sequenceFlags;
    const before = this.partial.get(key);
    const packets = (this.config.content?.(vcid, header.mapId) ?? 'packets') === 'packets';
    if (flags === 1 || flags === 3) {
      if (before) this.discard(key);
    } else if (!before) {
      this.dropped++;
      return [];
    }
    const unit = flags === 1 || flags === 3 ? copy(data) : concat([before!, data]);
    if (unit.length > this.config.maxLength) {
      this.discard(key);
      return [];
    }
    if (flags === 1 || flags === 0) {
      this.partial.set(key, unit);
      return [];
    }
    this.partial.delete(key);
    if (!packets) return [unit];
    // An unsegmented frame may carry several packets (4.3.1.8); a segmented unit is exactly one.
    const out: Uint8Array[] = [];
    let at = 0;
    while (at < unit.length) {
      const n = spacePacketLength(unit, at);
      if (n === undefined || at + n > unit.length || unit[at]! >> 5 !== 0 || (flags === 2 && n !== unit.length)) {
        this.dropped++;
        break;
      }
      out.push(copy(unit, at, at + n));
      at += n;
    }
    return out;
  }

  /** Forget partial units, for example after Unlock or a restart of the service. */
  reset(vcid?: number): void {
    for (const key of [...this.partial.keys()]) {
      if (vcid === undefined || key.startsWith(`${vcid}.`)) this.discard(key);
    }
  }

  snapshot(): TcReassemblerSnapshot {
    return { dropped: this.dropped, partial: Object.fromEntries([...this.partial].map(([k, v]) => [k, Array.from(v)])) };
  }

  private discard(key: string): void {
    this.partial.delete(key);
    this.dropped++;
  }
}
