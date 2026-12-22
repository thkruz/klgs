import { createReadStream, existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { decode, fromHex } from '@klgs/mission-klsat/codec';
import { HistoryStore, rebuildFromFile } from './history';
import type { StoredAttitude } from '@klgs/mission/api';

/** An attitude sample counts for a capture when it lies within this many ms of the capture time. */
export const ATTITUDE_WINDOW_MS = 10_000;
const SLACK_MS = 60_000;

export type Found = Extract<StoredAttitude, { found: true }>;

/** The attitude sample nearest [tMs] within the window, from one history store. Null when none. */
export function nearestAttitude(store: HistoryStore, target: string, tMs: number, session: string, windowMs = ATTITUDE_WINDOW_MS): Found | null {
  const ids = ['ATT_QX', 'ATT_QY', 'ATT_QZ', 'ATT_QW'];
  const r = store.query(target, ids, tMs - windowMs, tMs + windowMs, 4000);
  const x = r[0];
  if (!x || x.t.length === 0) return null;
  let best = 0;
  for (let i = 1; i < x.t.length; i++) if (Math.abs(x.t[i] - tMs) < Math.abs(x.t[best] - tMs)) best = i;
  const t = x.t[best];
  const q = r.map((s) => { const k = s.t.indexOf(t); return k < 0 ? NaN : s.v[k]; });
  if (!q.every(Number.isFinite)) return null;
  return { found: true, q: q as Found['q'], sampleUtcMs: t, offsetMs: t - tMs, session };
}

interface RangeEntry { bytes: number; ranges: Record<string, [number, number]> }

/** Range of attitude sample times per target in one session log, by streaming the file (nothing is kept in memory). */
async function scanRanges(file: string): Promise<Record<string, [number, number]>> {
  const out: Record<string, [number, number]> = {};
  const rl = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line || !line.includes('"rx"')) continue;
    try {
      const r = JSON.parse(line);
      if (r.dir !== 'rx' || typeof r.hex !== 'string') continue;
      const p = decode(fromHex(r.hex));
      if (p.kind !== 'attitude') continue;
      const cur = out[r.target];
      if (!cur) out[r.target] = [p.utcMs, p.utcMs]; else { cur[0] = Math.min(cur[0], p.utcMs); cur[1] = Math.max(cur[1], p.utcMs); }
    } catch { /* an invalid packet or a torn last line is not history */ }
  }
  return out;
}

/**
 * Finds the attitude at a capture time. The current session is searched from memory; earlier sessions are read from
 * their packets.jsonl, one at a time, and only when their attitude time range covers the capture. The per-session
 * ranges are remembered in a small file next to the image cache so a finished session is scanned once.
 */
export class AttitudeResolver {
  private ranges: Record<string, RangeEntry> = {};
  private loaded = false;
  constructor(private sessionsDir: string, private currentId: string, private current: HistoryStore, private rangeFile: string) {}

  private load() {
    if (this.loaded) return; this.loaded = true;
    try { this.ranges = JSON.parse(readFileSync(this.rangeFile, 'utf8')); } catch { this.ranges = {}; }
  }
  private save() {
    try { mkdirSync(dirname(this.rangeFile), { recursive: true }); writeFileSync(this.rangeFile, JSON.stringify(this.ranges)); } catch { /* the index is only a cache */ }
  }

  /** The current session only: cheap, used to retry after playback arrives. */
  inCurrent(target: string, tMs: number): Found | null { return nearestAttitude(this.current, target, tMs, this.currentId); }

  /** Search the current session and every earlier session that can cover [tMs]. A definite answer, found or not. */
  async resolve(target: string, tMs: number | null, nowMs: number): Promise<StoredAttitude> {
    if (tMs === null || !Number.isFinite(tMs) || tMs <= 0) return { found: false, reason: 'no-capture-time', searchedAtMs: nowMs, sessionsSearched: 0 };
    let best: Found | null = this.inCurrent(target, tMs);
    let searched = 1, logMissing = false;
    let names: string[] = [];
    try { names = readdirSync(this.sessionsDir).filter((n) => /^m-[\w-]+$/.test(n) && n !== this.currentId).sort().reverse(); } catch { /* none */ }
    this.load();
    let dirty = false;
    for (const id of names) {
      const dir = join(this.sessionsDir, id);
      const file = join(dir, 'packets.jsonl');
      if (!existsSync(file)) {
        // no packet log: it could only have covered the capture if the session ran then
        let created: number | null = null;
        try { created = Date.parse(JSON.parse(readFileSync(join(dir, 'mission.json'), 'utf8')).createdUtc); } catch { /* unknown */ }
        let end = created;
        try { end = statSync(join(dir, 'events.jsonl')).mtimeMs; } catch { /* none */ }
        if (created !== null && Number.isFinite(created) && end !== null && tMs >= created - SLACK_MS && tMs <= end + SLACK_MS) logMissing = true;
        continue;
      }
      let bytes = 0;
      try { bytes = statSync(file).size; } catch { continue; }
      let entry = this.ranges[id];
      if (!entry || entry.bytes !== bytes) {
        entry = { bytes, ranges: await scanRanges(file) };
        this.ranges[id] = entry; dirty = true;
      }
      const rg = entry.ranges[target];
      if (!rg || tMs < rg[0] - ATTITUDE_WINDOW_MS || tMs > rg[1] + ATTITUDE_WINDOW_MS) continue;
      const store = await rebuildFromFile(file);
      searched++;
      const f = nearestAttitude(store, target, tMs, id);
      if (f && (!best || Math.abs(f.offsetMs) < Math.abs(best.offsetMs))) best = f;
    }
    if (dirty) this.save();
    if (best) return best;
    return { found: false, reason: logMissing ? 'session-log-missing' : 'no-telemetry', searchedAtMs: nowMs, sessionsSearched: searched };
  }
}
