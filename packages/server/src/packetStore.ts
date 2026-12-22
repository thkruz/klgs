import { toHex } from '@klgs/mission-klsat/codec';
import type { Packet } from '@klgs/mission-klsat/codec';
import { TM_APIDS, apidName, apidRateHz, itemValues } from '@klgs/mission-klsat/layout';
import type { ItemValue } from '@klgs/mission-klsat/layout';
import type { TargetId } from '@klgs/mission/api';

/** The latest decoded packet and raw bytes per APID per target, with counters, for the Packets tab. Served over http, not pushed on the socket. */
export interface PacketSummary {
  apid: number;
  name: string;
  /** Packets of this type received this session. */
  count: number;
  /** Time of the last packet, ms (ground clock); null when none yet. */
  lastAtMs: number | null;
  /** Measured rate in packets per second from the last receive times; null with fewer than two packets. */
  rateHz: number | null;
  /** Nominal rate from the dictionary; null when on demand. */
  nominalHz: number | null;
  playbackCount: number;
}
export interface PacketDetail extends PacketSummary {
  seq: number;
  playback: boolean;
  utcMs: number;
  hex: string;
  /** First byte of the application data in hex; items carry absolute byte ranges. */
  items: ItemValue[];
  /** Decoded channel count of a housekeeping packet (6 in an old log, 7 now). */
  channels: number | null;
}
export interface PacketsReply { target: TargetId; nowMs: number; staleAfterMs: number; packets: PacketSummary[]; detail: PacketDetail | null }

interface Slot { count: number; playbackCount: number; times: number[]; lastAtMs: number | null; packet: Packet | null; bytes: Uint8Array | null }
const RATE_WINDOW = 20;

export class PacketStore {
  private slots: Record<TargetId, Map<number, Slot>> = { bench: new Map(), hackrf: new Map(), sim: new Map(), phone: new Map(), replay: new Map() };

  record(target: TargetId, apid: number, bytes: Uint8Array, packet: Packet, nowMs: number) {
    let s = this.slots[target].get(apid);
    if (!s) { s = { count: 0, playbackCount: 0, times: [], lastAtMs: null, packet: null, bytes: null }; this.slots[target].set(apid, s); }
    s.count++;
    if ('playback' in packet && packet.playback) s.playbackCount++;
    else { s.times.push(nowMs); if (s.times.length > RATE_WINDOW) s.times.shift(); }
    s.lastAtMs = nowMs; s.packet = packet; s.bytes = bytes.slice();
  }

  summary(target: TargetId, apid: number): PacketSummary {
    const s = this.slots[target].get(apid);
    const t = s?.times ?? [];
    const span = t.length >= 2 ? (t[t.length - 1] - t[0]) / 1000 : 0;
    return {
      apid, name: apidName(apid), count: s?.count ?? 0, lastAtMs: s?.lastAtMs ?? null,
      rateHz: span > 0 ? (t.length - 1) / span : null, nominalHz: apidRateHz(apid), playbackCount: s?.playbackCount ?? 0,
    };
  }

  /** Forget everything of one target (the replay target when a replay is opened, closed or rewound). */
  clear(target: TargetId) { this.slots[target].clear(); }
  list(target: TargetId): PacketSummary[] { return TM_APIDS.map((a) => this.summary(target, a)); }

  detail(target: TargetId, apid: number): PacketDetail | null {
    const s = this.slots[target].get(apid);
    if (!s?.packet || !s.bytes) return null;
    const p = s.packet;
    return {
      ...this.summary(target, apid), seq: p.seq, playback: 'playback' in p ? p.playback : false, utcMs: p.utcMs, hex: toHex(s.bytes),
      items: itemValues(apid, p, s.bytes), channels: p.kind === 'housekeeping' ? p.channels.length : null,
    };
  }

  reply(target: TargetId, apid: number | null, nowMs: number, staleAfterMs: number): PacketsReply {
    return { target, nowMs, staleAfterMs, packets: this.list(target), detail: apid === null ? null : this.detail(target, apid) };
  }
}
