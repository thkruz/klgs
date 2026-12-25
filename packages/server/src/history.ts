import { existsSync, readdirSync, readFileSync, statSync, readLines } from '@klgs/host/fs';
import { join } from '@klgs/host/path';
import dictionary from '@klgs/mission-klsat/protocol/dictionary.json';
import { decode, fromHex } from '@klgs/mission-klsat/codec';
import type { Packet } from '@klgs/mission-klsat/codec';

const dict = dictionary as any;

/** Points kept per channel and target: 24 h at 1 Hz. Older points are dropped first. */
export const HISTORY_MAX_POINTS: number = dict.limits.historyPointsPerChannel;

export interface ChannelInfo { id: string; unit: string; group: string; label: string }
export interface Point { t: number; v: number; pb: boolean }
export interface SeriesResult { id: string; unit: string; count: number; downsampled: boolean; t: number[]; v: number[]; pb: number[] }

const HK_PARTS = ['physical', 'simulated', 'effective'] as const;
const HK_SUFFIX: Record<string, string> = { physical: 'phys', simulated: 'sim', effective: 'eff' };

/** The full channel catalog, in display order. Ids are stable; the console may rely on them. */
export function channelCatalog(): ChannelInfo[] {
  const out: ChannelInfo[] = [];
  for (const c of dict.channels as any[]) {
    for (const part of HK_PARTS) out.push({ id: `${c.id}.${HK_SUFFIX[part]}`, unit: c.unit, group: c.group, label: `${c.id} ${part}` });
  }
  out.push({ id: 'OBC_RECORDER_DEPTH', unit: 'frames', group: 'OBC', label: 'recorder depth' });
  for (const [id, label] of [['ATT_QX', 'quaternion x'], ['ATT_QY', 'quaternion y'], ['ATT_QZ', 'quaternion z'], ['ATT_QW', 'quaternion w']]) {
    out.push({ id, unit: '', group: 'ADCS', label });
  }
  for (const [id, label] of [['ATT_ROLL', 'roll'], ['ATT_PITCH', 'pitch'], ['ATT_YAW', 'yaw']]) {
    out.push({ id, unit: 'deg', group: 'ADCS', label: `${label} (derived)` });
  }
  for (const c of dict.sensorChannels as any[]) out.push({ id: c.id, unit: c.unit, group: c.group, label: c.note });
  for (const c of dict.craftChannels as any[]) out.push({ id: c.id, unit: c.unit, group: c.group, label: c.note });
  for (const c of dict.gpsChannels as any[]) out.push({ id: c.id, unit: c.unit, group: c.group, label: c.note });
  for (const [id, label] of [
    ['LINK_HK_GAP_MS', 'time since previous live housekeeping frame'],
    ['LINK_ATT_GAP_MS', 'time since previous live attitude frame'],
    ['LINK_SENS_GAP_MS', 'time since previous live sensors frame'],
    ['LINK_GPS_GAP_MS', 'time since previous live GPS frame'],
    ['LINK_CRAFT_GAP_MS', 'time since previous live craft status frame'],
  ]) out.push({ id, unit: 'ms', group: 'COM', label });
  return out;
}
const CATALOG = channelCatalog();
const INFO = new Map(CATALOG.map((c) => [c.id, c]));

/** Body-to-bench quaternion to roll, pitch, yaw in degrees (Z-Y-X, yaw about z, pitch about y, roll about x). */
export function quaternionToEulerDeg(x: number, y: number, z: number, w: number): { roll: number; pitch: number; yaw: number } {
  const d = 180 / Math.PI;
  const roll = Math.atan2(2 * (w * x + y * z), 1 - 2 * (x * x + y * y));
  const pitch = Math.asin(Math.max(-1, Math.min(1, 2 * (w * y - z * x))));
  const yaw = Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z));
  return { roll: roll * d, pitch: pitch * d, yaw: yaw * d };
}

/** Time-ordered ring buffer of (t, v, playback flag). Grows on demand up to [cap]; then the oldest point is dropped. */
export class Series {
  private t = new Float64Array(256);
  private v = new Float64Array(256);
  private f = new Uint8Array(256);
  private head = 0;
  length = 0;
  constructor(private cap: number) {}

  private idx(i: number) { return (this.head + i) % this.t.length; }
  timeAt(i: number) { return this.t[this.idx(i)]; }
  valueAt(i: number) { return this.v[this.idx(i)]; }
  flagAt(i: number) { return this.f[this.idx(i)]; }

  private grow() {
    const n = Math.min(this.cap, this.t.length * 2);
    const t = new Float64Array(n), v = new Float64Array(n), f = new Uint8Array(n);
    for (let i = 0; i < this.length; i++) { const k = this.idx(i); t[i] = this.t[k]; v[i] = this.v[k]; f[i] = this.f[k]; }
    this.t = t; this.v = v; this.f = f; this.head = 0;
  }

  /** First logical index whose time is >= [time]. */
  lowerBound(time: number): number {
    let lo = 0, hi = this.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (this.timeAt(mid) < time) lo = mid + 1; else hi = mid; }
    return lo;
  }

  /** Insert in time order (equal times go after existing ones). Appending at the end is O(1); a playback point is placed by search. */
  insert(time: number, value: number, playback: boolean) {
    if (this.length === this.cap) {
      if (time < this.timeAt(0)) return; // older than everything kept
      this.head = (this.head + 1) % this.t.length; this.length--;
    } else if (this.length === this.t.length) this.grow();
    let pos = this.length;
    if (this.length > 0 && time < this.timeAt(this.length - 1)) {
      pos = this.lowerBound(time);
      while (pos < this.length && this.timeAt(pos) <= time) pos++;
      for (let i = this.length; i > pos; i--) {
        const a = this.idx(i), b = this.idx(i - 1);
        this.t[a] = this.t[b]; this.v[a] = this.v[b]; this.f[a] = this.f[b];
      }
    }
    const k = this.idx(pos);
    this.t[k] = time; this.v[k] = value; this.f[k] = playback ? 1 : 0;
    this.length++;
  }

  /**
   * Points with from <= t <= to, at most [maxPoints]. When more are in range, the range is cut into equal-count buckets
   * and each bucket keeps its minimum and its maximum (in time order), so a one-sample spike survives.
   */
  query(from: number, to: number, maxPoints: number): { t: number[]; v: number[]; pb: number[]; count: number; downsampled: boolean } {
    const a = this.lowerBound(from);
    let b = this.lowerBound(to);
    while (b < this.length && this.timeAt(b) <= to) b++;
    const count = Math.max(0, b - a);
    const t: number[] = [], v: number[] = [], pb: number[] = [];
    const push = (i: number) => { t.push(this.timeAt(i)); v.push(this.valueAt(i)); pb.push(this.flagAt(i)); };
    const max = Math.max(2, Math.floor(maxPoints));
    if (count <= max) { for (let i = a; i < b; i++) push(i); return { t, v, pb, count, downsampled: false }; }
    const buckets = Math.floor(max / 2);
    for (let k = 0; k < buckets; k++) {
      const s = a + Math.floor((count * k) / buckets), e = a + Math.floor((count * (k + 1)) / buckets);
      if (e <= s) continue;
      let lo = s, hi = s;
      for (let i = s + 1; i < e; i++) {
        if (this.valueAt(i) < this.valueAt(lo)) lo = i;
        if (this.valueAt(i) > this.valueAt(hi)) hi = i;
      }
      if (lo === hi) push(lo); else if (lo < hi) { push(lo); push(hi); } else { push(hi); push(lo); }
    }
    return { t, v, pb, count, downsampled: true };
  }
}

export interface Appended { id: string; t: number; v: number; pb: boolean }

interface TargetHistory {
  series: Map<string, Series>;
  lastLive: Map<string, number>; // packet kind -> receive time of the previous live packet
}

/** Per-target, per-channel time series built incrementally from decoded packets. */
export class HistoryStore {
  private targets = new Map<string, TargetHistory>();
  constructor(private maxPoints: number = HISTORY_MAX_POINTS) {}

  private target(id: string): TargetHistory {
    let h = this.targets.get(id);
    if (!h) { h = { series: new Map(), lastLive: new Map() }; this.targets.set(id, h); }
    return h;
  }

  /** Add the numeric content of one received packet; returns the points it added (for live subscribers). */
  ingest(target: string, p: Packet, receivedAtMs: number): Appended[] {
    const h = this.target(target);
    const out: Appended[] = [];
    const add = (id: string, t: number, v: number | null, pb: boolean) => {
      if (v === null || !Number.isFinite(v)) return;
      let s = h.series.get(id);
      if (!s) { s = new Series(this.maxPoints); h.series.set(id, s); }
      s.insert(t, v, pb);
      out.push({ id, t, v, pb });
    };
    const gap = (kind: string, id: string) => {
      if (p.kind === 'command' || ('playback' in p && p.playback)) return;
      const prev = h.lastLive.get(kind);
      h.lastLive.set(kind, receivedAtMs);
      if (prev !== undefined) add(id, p.utcMs, receivedAtMs - prev, false);
    };
    switch (p.kind) {
      case 'housekeeping': {
        (dict.channels as any[]).forEach((c, i) => {
          const s = p.channels[i];
          if (!s) return;   // a protocol 1 log has no sun sensor channel
          add(`${c.id}.phys`, p.utcMs, s.physical, p.playback);
          add(`${c.id}.sim`, p.utcMs, s.simulated, p.playback);
          add(`${c.id}.eff`, p.utcMs, s.effective, p.playback);
        });
        add('OBC_RECORDER_DEPTH', p.utcMs, p.recorderDepth, p.playback);
        gap('housekeeping', 'LINK_HK_GAP_MS');
        break;
      }
      case 'sensors': {
        const ids = (dict.sensorChannels as any[]).map((c) => c.id as string);
        const vals = [p.lightLux, p.pressureHpa, p.proximityCm, ...p.accel, ...p.gyro, ...p.mag];
        ids.forEach((id, i) => add(id, p.utcMs, vals[i], p.playback));
        gap('sensors', 'LINK_SENS_GAP_MS');
        break;
      }
      case 'craftStatus': {
        const vals = [...p.wheelRpm, ...p.dipoleAm2, ...p.panelW, p.control?.sunAngleDeg ?? null,
          ...(p.thermal?.tempC ?? Array(7).fill(null)), p.thermal ? Number(p.thermal.heaterOn) : null, p.pointing?.nadirAngleDeg ?? null];
        (dict.craftChannels as any[]).forEach((c, i) => add(c.id, p.utcMs, vals[i], p.playback));
        gap('craftStatus', 'LINK_CRAFT_GAP_MS');
        break;
      }
      case 'gps': {
        const ids = (dict.gpsChannels as any[]).map((c) => c.id as string);
        const vals = [p.simLatDeg, p.simLonDeg, p.simAltKm, p.simSpeedKmS, p.receiverState, p.satsInView, p.satsUsed,
          p.meanCn0DbHz, p.hAccM, p.fixAgeS, p.realLatDeg, p.realLonDeg, p.realAltM,
          p.netState ?? null, p.netAccM ?? null, p.netAgeS ?? null];
        ids.forEach((id, i) => add(id, p.utcMs, vals[i], p.playback));
        gap('gps', 'LINK_GPS_GAP_MS');
        break;
      }
      case 'attitude': {
        const [x, y, z, w] = p.q;
        if (![x, y, z, w].every((c) => Number.isFinite(c))) { gap('attitude', 'LINK_ATT_GAP_MS'); break; }
        add('ATT_QX', p.utcMs, x, p.playback); add('ATT_QY', p.utcMs, y, p.playback);
        add('ATT_QZ', p.utcMs, z, p.playback); add('ATT_QW', p.utcMs, w, p.playback);
        const e = quaternionToEulerDeg(x as number, y as number, z as number, w as number);
        add('ATT_ROLL', p.utcMs, e.roll, p.playback); add('ATT_PITCH', p.utcMs, e.pitch, p.playback); add('ATT_YAW', p.utcMs, e.yaw, p.playback);
        gap('attitude', 'LINK_ATT_GAP_MS');
        break;
      }
      default: break;
    }
    return out;
  }

  /** Forget everything held for [target] (a replay starting over). */
  clearTarget(target: string) { this.targets.delete(target); }

  targetIds(): string[] { return [...this.targets.keys()]; }

  /** Channels that have at least one point, with counts and time span. */
  channels(target: string): { id: string; unit: string; count: number; firstT: number; lastT: number }[] {
    const h = this.targets.get(target);
    if (!h) return [];
    return CATALOG.filter((c) => (h.series.get(c.id)?.length ?? 0) > 0).map((c) => {
      const s = h.series.get(c.id)!;
      return { id: c.id, unit: c.unit, count: s.length, firstT: s.timeAt(0), lastT: s.timeAt(s.length - 1) };
    });
  }

  /** Ids in [ids] that are not channel ids at all. */
  unknown(ids: string[]): string[] { return ids.filter((id) => !INFO.has(id)); }

  query(target: string, ids: string[], from: number, to: number, maxPoints: number): SeriesResult[] {
    const h = this.targets.get(target);
    return ids.filter((id) => INFO.has(id)).map((id) => {
      const s = h?.series.get(id);
      const info = INFO.get(id)!;
      if (!s) return { id, unit: info.unit, count: 0, downsampled: false, t: [], v: [], pb: [] };
      const q = s.query(from, to, maxPoints);
      return { id, unit: info.unit, ...q };
    });
  }

  /** Total points held, for tests and the bound check. */
  pointCount(target: string): number {
    let n = 0;
    for (const s of this.targets.get(target)?.series.values() ?? []) n += s.length;
    return n;
  }
}

/** Rebuild a store from a session's packets.jsonl: every received (`dir: "rx"`) packet that decodes, in file order. */
export async function rebuildFromFile(file: string, maxPoints: number = HISTORY_MAX_POINTS): Promise<HistoryStore> {
  const store = new HistoryStore(maxPoints);
  await ingestFile(store, file);
  return store;
}

/** Feed every received packet of a packets.jsonl into [store] (a resumed session refills its live store this way). [each] gets every packet too. Returns the packet count. */
export async function ingestFile(store: HistoryStore, file: string, each?: (target: string, p: Packet, receivedAtMs: number) => void): Promise<number> {
  let n = 0;
  if (!existsSync(file)) return n;
  for await (const line of readLines(file)) {
    if (!line) continue;
    try {
      const r = JSON.parse(line);
      if (r.dir !== 'rx' || typeof r.hex !== 'string') continue;
      const p = decode(fromHex(r.hex));
      store.ingest(r.target, p, r.t); each?.(r.target, p, r.t);
      n++;
    } catch { /* an invalid packet or a torn last line is not history */ }
  }
  return n;
}

export interface SessionInfo {
  missionId: string; createdUtc: string | null; live: boolean; packetsBytes: number;
}

/** Past and current sessions under [dir], newest first. Read-only: nothing is created or changed. */
export function listSessions(dir: string, currentId: string): SessionInfo[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => /^m-[\w-]+$/.test(n)).sort().reverse().map((missionId) => {
    let createdUtc: string | null = null;
    try { createdUtc = JSON.parse(readFileSync(join(dir, missionId, 'mission.json'), 'utf8')).createdUtc ?? null; } catch { /* none */ }
    let packetsBytes = 0;
    try { packetsBytes = statSync(join(dir, missionId, 'packets.jsonl')).size; } catch { /* none */ }
    return { missionId, createdUtc, live: missionId === currentId, packetsBytes };
  });
}
