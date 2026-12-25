import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, readLines } from '@klgs/host/fs';
import { join } from '@klgs/host/path';
import { OPCODE_NAMES, decode, fromHex } from '@klgs/mission-klsat/codec';
import { INSTRUCTOR_OPS } from '@klgs/mission-klsat/commands';
import type { Packet } from '@klgs/mission-klsat/codec';
import { HistoryStore, channelCatalog } from './history';
import { MissionClock } from './missionClock';
import type { ClockSchedule } from './missionClock';

/** Session folders under ground/sessions: m-YYYYMMDD-NN. */
export const SESSION_ID = /^m-[\w-]+$/;
export const INSTRUCTOR_NAMES: ReadonlySet<string> = new Set([...INSTRUCTOR_OPS].map((op) => OPCODE_NAMES[op]));
/**
 * An event that no trainee may see. The mark says that the instructor sent the command. The name covers recordings without the mark,
 * and a trainee's own try of an instructor command, which must not say what the instructor can do.
 */
export const aboutInstructor = (e: { instructor?: boolean; detail?: any }): boolean => !!e.instructor || INSTRUCTOR_NAMES.has(e.detail?.name);
const CATALOG = channelCatalog();
const INFO = new Map(CATALOG.map((c) => [c.id, c]));
export const REAL_COORD_IDS = new Set(['GPS_REAL_LAT', 'GPS_REAL_LON', 'GPS_REAL_ALT']);

export interface SessionSummary {
  missionId: string; label: string; createdUtc: string | null; live: boolean;
  /** receive time of the first and last logged packet at the ground (ms), null for an empty log */
  startMs: number | null; endMs: number | null; durationS: number;
  /** the target that sent most packets */
  source: 'phone' | 'sim' | 'bench' | 'hackrf' | null;
  packets: number; bytes: number;
}

// ---------- label sidecar ----------
const labelFile = (dir: string, id: string) => join(dir, id, 'label.json');
export function readLabel(dir: string, id: string): string {
  try { return String(JSON.parse(readFileSync(labelFile(dir, id), 'utf8')).label ?? ''); } catch { return ''; }
}
export function writeLabel(dir: string, id: string, label: string): void {
  if (!SESSION_ID.test(id) || !existsSync(join(dir, id))) throw new Error('unknown session');
  writeFileSync(labelFile(dir, id), JSON.stringify({ label: label.slice(0, 120) }));
}

// ---------- packet log reading ----------
/** [instructor]: an instructor command or its answer, which is no traffic of the operators. */
export interface LogRecord { t: number; dir: 'rx' | 'tx'; target: string; hex: string; instructor?: boolean }

/** Every line of a packets.jsonl in file order; a torn or invalid line is skipped. */
export async function* readLog(file: string): AsyncGenerator<LogRecord> {
  if (!existsSync(file)) return;
  for await (const line of readLines(file)) {
    if (!line) continue;
    try {
      const r = JSON.parse(line);
      if ((r.dir === 'rx' || r.dir === 'tx') && typeof r.hex === 'string' && typeof r.t === 'number') yield r as LogRecord;
    } catch { /* torn line */ }
  }
}

export async function* readEvents(dir: string, id: string): AsyncGenerator<{ t: number; kind: string; target?: string; detail?: any; instructor?: boolean }> {
  const file = join(dir, id, 'events.jsonl');
  if (!existsSync(file)) return;
  for await (const line of readLines(file)) {
    if (!line) continue;
    try { const e = JSON.parse(line); if (typeof e.t === 'number' && typeof e.kind === 'string') yield e; } catch { /* torn line */ }
  }
}

// ---------- mission time ----------
/** Without an answer to a schedule, packets have the mission clock of the old one for this long. */
export const SCHEDULE_ACK_MS = 10_000;

/** Finds the mission time of a recorded session: give it every packet in the order of the log. */
export async function clockReader(dir: string, id: string) {
  const sent = new Map<string, (ClockSchedule & { ackAtMs: number })[]>(), clocks = new Map<string, MissionClock>();
  for await (const e of readEvents(dir, id)) {
    if (!e.target) continue;
    const list = sent.get(e.target) ?? [], last = list.at(-1);
    if (e.kind === 'schedule_sent' && typeof e.detail?.startUtcMs === 'number') {
      list.push({ sentAtMs: e.detail.sentAtMs ?? e.t, ackAtMs: e.t + SCHEDULE_ACK_MS, startUtcMs: e.detail.startUtcMs, rate: Number(e.detail.rate) || 1 }); sent.set(e.target, list);
    } else if (e.kind === 'schedule_ack' && last) last.ackAtMs = Math.min(last.ackAtMs, e.t);
  }
  const of = (target: string) => { let c = clocks.get(target); if (!c) clocks.set(target, c = new MissionClock()); return c; };
  return {
    of,
    packet: (target: string, p: Packet, receivedAtMs: number) => {
      if (p.kind !== 'housekeeping' || p.playback) return;
      // One from the millisecond of the upload was sent before it: the craft needs longer to answer.
      const schedule = sent.get(target)?.findLast((s) => s.sentAtMs < receivedAtMs);
      if (schedule && schedule.ackAtMs <= receivedAtMs) of(target).read(p.utcMs, p.missionElapsedS, schedule, receivedAtMs);
    },
  };
}
/** The clocks of a recorded session for its events, which have the time of the ground's computer and not that of the craft. */
async function sessionClocks(dir: string, id: string) {
  const clocks = await clockReader(dir, id);
  for await (const r of readLog(join(dir, id, 'packets.jsonl'))) {
    if (r.dir !== 'rx') continue;
    try { clocks.packet(r.target, { ...decode(fromHex(r.hex)), utcMs: r.t }, r.t); } catch { /* an invalid packet */ }
  }
  return clocks;
}
const utcCell = (ms: number | null) => (ms === null ? '' : new Date(Math.round(ms)).toISOString());

// ---------- session summaries (cached by file size and mtime) ----------
type Scan = Omit<SessionSummary, 'label' | 'live' | 'missionId' | 'createdUtc'>;
const summaryCache = new Map<string, { key: string; s: Scan }>();

async function scan(file: string): Promise<Scan> {
  let packets = 0, startMs: number | null = null, endMs: number | null = null;
  const per: Record<string, number> = {};
  let hidden = 0;
  for await (const r of readLog(file)) {
    if (r.instructor) { hidden += new TextEncoder().encode(JSON.stringify(r)).length + 1; continue; }
    packets++;
    if (r.dir === 'rx') per[r.target] = (per[r.target] ?? 0) + 1;
    if (startMs === null) startMs = r.t;
    endMs = r.t;
  }
  const src = (['phone','sim','bench','hackrf'] as const).filter(id=>per[id]).sort((a,b)=>per[b]-per[a])[0] ?? null;
  let bytes = 0;
  try { bytes = statSync(file).size - hidden; } catch { /* none */ }
  return { startMs, endMs, durationS: startMs !== null && endMs !== null ? Math.round((endMs - startMs) / 1000) : 0, source: src, packets, bytes };
}

export async function sessionSummary(dir: string, id: string, currentId: string): Promise<SessionSummary> {
  const file = join(dir, id, 'packets.jsonl');
  let createdUtc: string | null = null;
  try { createdUtc = JSON.parse(readFileSync(join(dir, id, 'mission.json'), 'utf8')).createdUtc ?? null; } catch { /* none */ }
  let key = 'none';
  try { const st = statSync(file); key = `${st.size}:${st.mtimeMs}`; } catch { /* none */ }
  let c = summaryCache.get(file);
  if (!c || c.key !== key) { c = { key, s: await scan(file) }; summaryCache.set(file, c); }
  return { ...c.s, missionId: id, label: readLabel(dir, id), createdUtc, live: id === currentId };
}

export async function listSessionSummaries(dir: string, currentId: string): Promise<SessionSummary[]> {
  if (!existsSync(dir)) return [];
  const ids = readdirSync(dir).filter((n) => SESSION_ID.test(n) && existsSync(join(dir, n, 'mission.json'))).sort().reverse();
  const out: SessionSummary[] = [];
  for (const id of ids) out.push(await sessionSummary(dir, id, currentId));
  return out;
}

/** The recorded device profile / hello of a session, if any: the first hello event of [target]. */
export async function recordedHello(dir: string, id: string, target: string): Promise<any | null> {
  for await (const e of readEvents(dir, id)) if (e.kind === 'hello' && e.target === target && e.detail) return e.detail;
  return null;
}

// ---------- channel availability ----------
export interface Availability { id: string; unit: string; label: string; group: string; count: number }

/** Channels with data in a session for [target], from one pass over the log. */
export async function channelAvailability(dir: string, id: string, target: string): Promise<Availability[]> {
  const counts = new Map<string, number>();
  for await (const pts of pointsOf(join(dir, id, 'packets.jsonl'), target)) for (const p of pts.points) counts.set(p.id, (counts.get(p.id) ?? 0) + 1);
  return CATALOG.filter((c) => counts.has(c.id)).map((c) => ({ id: c.id, unit: c.unit, label: c.label, group: c.group, count: counts.get(c.id)! }));
}

// ---------- points ----------
export interface PacketPoints { receivedAt: number; packet: Packet; points: { id: string; t: number; v: number; pb: boolean }[] }

/**
 * The numeric points of every received packet of [target], in file order. Real coordinates are dropped unless the packet itself
 * says the real-coordinates switch was on (realSent); the flight sends NaN otherwise, and this is a second guard.
 */
export async function* pointsOf(file: string, target: string): AsyncGenerator<PacketPoints> {
  const store = new HistoryStore(1);
  for await (const r of readLog(file)) {
    if (r.dir !== 'rx' || r.target !== target) continue;
    let p: Packet;
    try { p = decode(fromHex(r.hex)); } catch { continue; }
    let points = store.ingest(target, p, r.t);
    if (p.kind === 'gps' && !p.realSent) points = points.filter((x) => !REAL_COORD_IDS.has(x.id));
    yield { receivedAt: r.t, packet: p, points };
  }
}

// ---------- CSV ----------
export interface CsvOptions {
  target: string;
  channels: string[];
  fromMs?: number; toMs?: number;
  /** resample interval in seconds with last-value hold; 0 or undefined = every sample */
  resampleS?: number;
  /** a held value is blanked once its age exceeds this many seconds (default: 5 x the interval, at least 10 s) */
  holdMaxS?: number;
}

const csvCell = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
const num = (v: number) => (Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(9))));
export const csvHeader = (ids: string[]) => ['utc', 'mission_time_s', 'mission_utc', ...ids.map((id) => csvCell(`${id} [${INFO.get(id)?.unit || '-'}]`))].join(',');

interface Col { t: number[]; v: number[] }

/**
 * Stream a session's channels as CSV: [write] gets the header and then blocks of rows. Only the chosen channels are held
 * (as number arrays); the browser never sees more than the download. Throws on an unknown channel.
 */
export async function writeCsv(dir: string, id: string, o: CsvOptions, write: (chunk: string) => Promise<void> | void): Promise<number> {
  const bad = o.channels.filter((c) => !INFO.has(c));
  if (bad.length) throw new Error(`unknown channel ${bad.join(', ')}`);
  const want = new Set(o.channels);
  const cols = new Map<string, Col>(o.channels.map((c) => [c, { t: [], v: [] }]));
  const anchors: { t: number; m: number }[] = [], clocks = await clockReader(dir, id), clock = clocks.of(o.target);
  const from = o.fromMs ?? -Infinity, to = o.toMs ?? Infinity;
  for await (const pp of pointsOf(join(dir, id, 'packets.jsonl'), o.target)) {
    const p = pp.packet; clocks.packet(o.target, p, pp.receivedAt);
    if (p.kind === 'housekeeping' && !p.playback && p.missionElapsedS > 0) anchors.push({ t: p.utcMs, m: p.missionElapsedS });
    for (const pt of pp.points) {
      if (!want.has(pt.id) || pt.t < from || pt.t > to) continue;
      const c = cols.get(pt.id)!;
      c.t.push(pt.t); c.v.push(pt.v);
    }
  }
  // playback points arrive out of order: sort each column by time (stable)
  for (const c of cols.values()) {
    let sorted = true;
    for (let i = 1; i < c.t.length; i++) if (c.t[i] < c.t[i - 1]) { sorted = false; break; }
    if (sorted) continue;
    const order = c.t.map((_, i) => i).sort((a, b) => c.t[a] - c.t[b] || a - b);
    c.t = order.map((i) => c.t[i]); c.v = order.map((i) => c.v[i]);
  }
  anchors.sort((a, b) => a.t - b.t);
  const mission = (t: number): string => {
    let lo = 0, hi = anchors.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (anchors[mid].t <= t) lo = mid + 1; else hi = mid; }
    const a = anchors[lo - 1];
    const part = clock.parts.findLast((p) => p.fromMs <= t), isNear = a && t - a.t <= 10_000 && !(part && a.t < part.fromMs);
    return `${isNear ? num(Math.round(a.m + ((t - a.t) / 1000) * (part?.rate ?? 1))) : ''},${utcCell(clock.at(t))}`;
  };
  await write(csvHeader(o.channels) + '\n');
  if (o.resampleS && o.resampleS > 0) {
    let first = Infinity, last = -Infinity;
    for (const c of cols.values()) if (c.t.length) { first = Math.min(first, c.t[0]); last = Math.max(last, c.t[c.t.length - 1]); }
    const step = o.resampleS * 1000;
    const holdMax = (o.holdMaxS ?? Math.max(10, o.resampleS * 5)) * 1000;
    const idx = new Map<string, number>(o.channels.map((c) => [c, -1]));
    let rows = 0, buf: string[] = [];
    if (Number.isFinite(first)) {
      const start = Math.ceil(first / step) * step;
      for (let t = start; t <= last; t += step) {
        const cells: string[] = [];
        for (const ch of o.channels) {
          const c = cols.get(ch)!;
          let i = idx.get(ch)!;
          while (i + 1 < c.t.length && c.t[i + 1] <= t) i++;
          idx.set(ch, i);
          cells.push(i >= 0 && t - c.t[i] <= holdMax ? num(c.v[i]) : '');
        }
        buf.push([new Date(t).toISOString(), mission(t), ...cells].join(','));
        rows++;
        if (buf.length >= 2000) { await write(buf.join('\n') + '\n'); buf = []; }
      }
    }
    if (buf.length) await write(buf.join('\n') + '\n');
    return rows;
  }
  // every sample: the union of the sample times, a cell per channel that has a point at exactly that time
  const pos = new Map<string, number>(o.channels.map((c) => [c, 0]));
  let rows = 0, buf: string[] = [];
  for (;;) {
    let t = Infinity;
    for (const ch of o.channels) { const c = cols.get(ch)!; const i = pos.get(ch)!; if (i < c.t.length && c.t[i] < t) t = c.t[i]; }
    if (!Number.isFinite(t)) break;
    const cells: string[] = [];
    for (const ch of o.channels) {
      const c = cols.get(ch)!; let i = pos.get(ch)!;
      if (i < c.t.length && c.t[i] === t) { cells.push(num(c.v[i])); while (i < c.t.length && c.t[i] === t) i++; pos.set(ch, i); } else cells.push('');
    }
    buf.push([new Date(t).toISOString(), mission(t), ...cells].join(','));
    rows++;
    if (buf.length >= 2000) { await write(buf.join('\n') + '\n'); buf = []; }
  }
  if (buf.length) await write(buf.join('\n') + '\n');
  return rows;
}

/** Commands issued in a session, from the event log (sent and refused), as CSV. Instructor commands and their answers are left out: anyone may download this file. */
export async function writeCommandsCsv(dir: string, id: string, write: (chunk: string) => Promise<void> | void): Promise<number> {
  await write('utc,target,event,command,args,commandId,role,position,reason,mission_utc\n');
  const clocks = await sessionClocks(dir, id), mission = (e: { t: number; target?: string }) => utcCell(e.target ? clocks.of(e.target).at(e.t) : null);
  let n = 0;
  const names = new Map<unknown, string>();
  const hidden = new Set<unknown>();
  for await (const e of readEvents(dir, id)) {
    const d = e.detail ?? {};
    const secret = aboutInstructor(e);
    if (secret && d.commandId !== undefined) hidden.add(d.commandId);
    if (secret || (d.commandId !== undefined && hidden.has(d.commandId))) continue;
    if (e.kind === 'verification') {
      // Craft's answer to a command (accepted, completed, rejected, failed): one row per stage.
      await write([new Date(e.t).toISOString(), e.target ?? '', String(d.stage ?? 'verification'), names.get(d.commandId) ?? '', '',
        String(d.commandId ?? ''), '', '', csvCell(String(d.reason ?? '')), mission(e)].join(',') + '\n');
      n++;
      continue;
    }
    if (e.kind !== 'command_sent' && e.kind !== 'command_refused') continue;
    if (d.commandId !== undefined) names.set(d.commandId, String(d.name ?? ''));
    await write([new Date(e.t).toISOString(), e.target ?? '', e.kind === 'command_sent' ? 'sent' : 'refused', d.name ?? '', csvCell(JSON.stringify(d.args ?? {})),
      d.commandId ?? '', d.role ?? '', d.position ?? '', csvCell(d.holdOverride ? `through the command hold: ${d.holdOverride}` : String(d.reason ?? '')), mission(e)].map((x) => (typeof x === 'string' ? x : String(x))).join(',') + '\n');
    n++;
  }
  return n;
}

/** Limit crossings and stale / recovered events of a session (kind sys_event), as CSV. */
export async function writeLimitsCsv(dir: string, id: string, write: (chunk: string) => Promise<void> | void): Promise<number> {
  await write('utc,target,kind,level,tag,text,mission_utc\n');
  const clocks = await sessionClocks(dir, id);
  let n = 0;
  for await (const e of readEvents(dir, id)) {
    if (e.kind !== 'sys_event') continue;
    const d = e.detail ?? {};
    await write([new Date(e.t).toISOString(), e.target ?? '', d.kind ?? '', d.level ?? '', d.tag ?? '', csvCell(String(d.text ?? '')), utcCell(e.target ? clocks.of(e.target).at(e.t) : null)].join(',') + '\n');
    n++;
  }
  return n;
}
