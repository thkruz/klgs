/**
 * What cybersecurity watches: who connected, what was refused, and signs that somebody else talks to the spacecraft. Repeats of the same
 * thing become one row with a count, so a client that tries again and again can not push everything else out of the log.
 */
import type { CommandAttempt, ConsolePosition, Role, SecurityEvent } from './api';
import type { QueueEvent } from './commandQueue';

export const SECURITY_LOG_SIZE = 200;
/** The same event again within this time after the last one joins its row. */
export const REPEAT_MS = 60_000;

export type SecurityReport = Omit<SecurityEvent, 'id' | 'atMs' | 'lastAtMs' | 'count'>;
export interface SecuritySnapshot { events: SecurityEvent[]; nextId: number }

export class SecurityLog {
  private readonly rows: SecurityEvent[];
  private nextId: number;
  constructor(private readonly now: () => number, saved?: SecuritySnapshot) {
    const s = structuredClone(saved);
    this.rows = s?.events ?? []; this.nextId = s?.nextId ?? 1;
  }
  snapshot(): SecuritySnapshot { return structuredClone({ events: this.rows, nextId: this.nextId }); }

  /** Log it. Returns the new row, or null when it joined an earlier one. */
  add(r: SecurityReport): SecurityEvent | null {
    const now = this.now();
    const same = this.rows.findLast((e) => e.kind === r.kind && e.target === r.target && e.source === r.source && e.text === r.text);
    if (same && now - same.lastAtMs <= REPEAT_MS) { same.count++; same.lastAtMs = now; return null; }
    const row: SecurityEvent = { ...r, id: this.nextId++, atMs: now, lastAtMs: now, count: 1 };
    this.rows.push(row);
    if (this.rows.length > SECURITY_LOG_SIZE) this.rows.shift();
    return row;
  }
  /** Newest first, by the last time each happened. */
  view(max = 100): SecurityEvent[] {
    return [...this.rows].sort((a, b) => b.lastAtMs - a.lastAtMs || b.id - a.id).slice(0, max);
  }
}

/** Who sees the security log. */
export const seesSecurity = (role: Role, position: ConsolePosition) => position !== 'WALL' && (role === 'instructor' || position === 'CYBER' || position === 'FLIGHT');

/** A command that the approved plan does not have, or null. */
export function offPlanReport(a: CommandAttempt, target: SecurityEvent['target']): SecurityReport | null {
  if (!a.plan || !('reason' in a.plan)) return null;
  return { kind: 'off_plan', level: 'caution', target, source: `${a.role} at ${a.position}`, text: `Sent ${a.name} outside plan revision ${a.plan.revision}: ${a.plan.reason}` };
}

/** What a command attempt means for security, or null for ordinary commanding. The name of an instructor command stays out of the text. */
export function attemptReport(a: CommandAttempt, target: SecurityEvent['target']): SecurityReport | null {
  const name = a.channel === 'instructor' ? 'an instructor command' : a.name;
  const source = `${a.role} at ${a.position}`;
  if (a.outcome === 'refused' && a.rule === 'authority') return { kind: 'authority_refused', level: 'caution', target, source, text: `Tried ${name} without the authority` };
  if (a.outcome === 'sent' && a.holdOverride) return { kind: 'hold_override', level: 'caution', target, source, text: `Sent ${name} through the command hold: ${a.holdOverride}` };
  return null;
}

/** What a queue action means for security, or null. The command that goes out later is judged as an attempt of its own. */
export function queueReport(e: QueueEvent, target: SecurityEvent['target']): SecurityReport | null {
  if (e.refused === undefined || e.rule !== 'authority') return null;
  const what = e.name === undefined ? '' : ` ${e.name === 'instructor command' ? 'an instructor command' : e.name}`;
  return { kind: 'authority_refused', level: 'caution', target, source: `${e.role} at ${e.position}`, text: `Tried the queue action ${e.action}${what ? ` on${what}` : ''} without the authority` };
}
