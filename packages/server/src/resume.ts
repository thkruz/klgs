import { existsSync, readFileSync } from '@klgs/host/fs';
import { join } from '@klgs/host/path';
import type { Schedule, ScheduleMeta } from '@klgs/passes/schedule';
import { RUN_FILE, readRunFile, windowOpen } from './runFile';
import type { RunFile, SentRecord, SentTarget } from './runFile';

export interface ResumePlan { run: RunFile; how: 'run file' | 'adopted from events.jsonl' }

export interface ResumeOptions {
  sessionsDir: string;
  /** KLSAT_NEW_SESSION=1: never resume */
  newSession?: boolean;
  /** KLSAT_RESUME_SESSION=<id>: rebuild the run from that session's events.jsonl and mission.json */
  resumeSession?: string;
  /** KLSAT_SCHEDULE_FILE, used by adoption when the session has no mission.json schedule */
  scheduleFile?: string;
  nowMs: number;
}

interface Ev { t: number; kind: string; target?: string; detail?: any }

export function readEventsSync(file: string): Ev[] {
  if (!existsSync(file)) return [];
  const out: Ev[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    try { const e = JSON.parse(line); if (typeof e.t === 'number' && typeof e.kind === 'string') out.push(e); } catch { /* torn last line */ }
  }
  return out;
}

/** Decide whether this start continues an earlier session. Returns null for a fresh session; throws when an explicit adoption cannot be done. */
export function planResume(o: ResumeOptions): ResumePlan | null {
  if (o.newSession) return null;
  if (o.resumeSession) return { run: adoptRun(o), how: 'adopted from events.jsonl' };
  const run = readRunFile(o.sessionsDir);
  if (!run || !existsSync(join(o.sessionsDir, run.missionId))) return null;
  return windowOpen(run, o.nowMs) ? { run, how: 'run file' } : null;
}

/**
 * Rebuild a run file for a session that was started before current-run.json existed.
 * From events.jsonl: mission_start (id, source), schedule_sent (t = sentAtMs, target, rate, startUtcMs, linkMode, events),
 * schedule_ack (t = ackAtMs), link_mode_set. The schedule itself comes from the session's mission.json (the schedule as sent,
 * written by the old code at every send), else from the schedule file. Either way it is checked against the schedule_sent event.
 */
export function adoptRun(o: ResumeOptions): RunFile {
  const id = o.resumeSession!;
  if (!/^m-[\w-]+$/.test(id)) throw new Error(`KLSAT_RESUME_SESSION: bad session id ${id}`);
  const dir = join(o.sessionsDir, id);
  if (!existsSync(dir)) throw new Error(`KLSAT_RESUME_SESSION: no session folder ${id}`);
  const evs = readEventsSync(join(dir, 'events.jsonl'));
  const start = evs.find((e) => e.kind === 'mission_start');
  if (!start) throw new Error(`KLSAT_RESUME_SESSION: ${id} has no mission_start event`);
  const lastSent = new Map<string, Ev>();
  for (const e of evs) if (e.kind === 'schedule_sent' && (e.target === 'sim' || e.target === 'phone')) lastSent.set(e.target, e);
  if (lastSent.size === 0) throw new Error(`KLSAT_RESUME_SESSION: ${id} never sent a schedule, nothing to restore (start a new session)`);

  let schedule: Schedule | null = null; let meta: ScheduleMeta | null = null; let source = String(start.detail?.scheduleSource ?? 'adopted');
  let fromMission = false;
  try {
    const mj = JSON.parse(readFileSync(join(dir, 'mission.json'), 'utf8'));
    if (mj.schedule?.type === 'schedule') { schedule = mj.schedule; meta = mj.scheduleMeta ?? null; source = mj.scheduleSource ?? source; fromMission = true; }
  } catch { /* fall back to the file */ }
  if (!schedule) {
    if (!o.scheduleFile) throw new Error(`KLSAT_RESUME_SESSION: ${id} has no usable mission.json schedule; set KLSAT_SCHEDULE_FILE`);
    schedule = JSON.parse(readFileSync(o.scheduleFile, 'utf8')) as Schedule;
    meta = JSON.parse(readFileSync(o.scheduleFile.replace(/\.json$/, '.meta.json'), 'utf8')) as ScheduleMeta;
    schedule.missionId = id;
  }
  if (!meta && o.scheduleFile) { try { meta = JSON.parse(readFileSync(o.scheduleFile.replace(/\.json$/, '.meta.json'), 'utf8')) as ScheduleMeta; } catch { /* none */ } }
  if (!meta) throw new Error(`KLSAT_RESUME_SESSION: no schedule meta (pass list) for ${id}; set KLSAT_SCHEDULE_FILE`);

  const lastMode = [...evs].reverse().find((e) => e.kind === 'link_mode_set');
  const sent: RunFile['sent'] = {};
  for (const [target, e] of lastSent) {
    const d = e.detail ?? {};
    // the schedule must be the one that was uploaded
    if (d.startUtcMs !== schedule.startUtcMs || d.rate !== schedule.rate || d.events !== schedule.events.length) {
      throw new Error(`KLSAT_RESUME_SESSION: the schedule (${fromMission ? 'mission.json' : 'file'}) does not match the schedule_sent event of ${id} (startUtcMs, rate or event count differ)`);
    }
    const ack = evs.find((x) => x.kind === 'schedule_ack' && x.target === target && x.t >= e.t);
    const rec: SentRecord = { sentAtMs: typeof d.sentAtMs === 'number' ? d.sentAtMs : e.t, ackAtMs: ack ? ack.t : null, missionId: id, schedule: { ...schedule, missionId: id, linkMode: d.linkMode ?? schedule.linkMode } };
    sent[target as SentTarget] = rec;
  }
  const linkMode = (lastMode?.detail?.mode ?? [...lastSent.values()].pop()!.detail?.linkMode ?? schedule.linkMode) as 'MISSION' | 'ENGINEERING';
  schedule = { ...schedule, missionId: id, linkMode };
  const run: RunFile = {
    version: 1, missionId: id, startedAtMs: start.t, updatedAtMs: o.nowMs, scheduleSource: source, scheduleFile: o.scheduleFile ?? null,
    linkMode, schedule, scheduleMeta: meta, sent, adoptedFrom: id,
  };
  if (!windowOpen(run, o.nowMs)) throw new Error(`KLSAT_RESUME_SESSION: the schedule of ${id} has run out (its window ended before now)`);
  return run;
}

export { RUN_FILE };
