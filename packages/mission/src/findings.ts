/**
 * Findings of the analysis: what ANALYSIS or the instructor concludes from the data, for the whole team. FLIGHT confirms that it read one.
 * A finding is a record only and changes nothing else. It is never edited: a wrong one is withdrawn with a reason, and stays in the list.
 */
import { MAX_FINDINGS, MAX_FINDING_CHANNELS, MAX_FINDING_REASON, MAX_FINDING_TEXT, MAX_FINDING_TITLE } from './api';
import type { ConsolePosition, Finding, Role, TargetId } from './api';
import { mayAcknowledgeFindings, mayWriteFindings } from './positions';
import type { SecurityReport } from './security';
import { readText } from './texts';

export interface FindingsSnapshot { findings: Finding[]; nextId: number }
/** What the session's event log records of one change. */
export interface FindingLogEntry { action: 'add' | 'acknowledge' | 'withdraw'; id: number; role: Role; position: ConsolePosition; title?: string; text?: string }
export type FindingResult = { entry: FindingLogEntry } | { refused: string; report?: SecurityReport };

const ACTIONS = ['add', 'acknowledge', 'withdraw'] as const;

export class Findings {
  /** Oldest first. A change replaces the object, so a view taken earlier stays as it was. */
  private readonly rows: Finding[];
  private nextId: number;
  constructor(private readonly now: () => number, saved?: FindingsSnapshot) {
    const s = structuredClone(saved);
    this.rows = s?.findings ?? []; this.nextId = s?.nextId ?? 1;
  }
  snapshot(): FindingsSnapshot { return structuredClone({ findings: this.rows, nextId: this.nextId }); }
  /** Newest first. */
  view(): Finding[] { return [...this.rows].reverse(); }

  /** One finding message. It comes from a socket, so every field is checked, and a refused message changes nothing. */
  act(role: Role, position: ConsolePosition, message: object, selected: TargetId | null): FindingResult {
    const m = message as Record<string, unknown>, by = { role, position };
    const action = ACTIONS.find((a) => a === m.action);
    const allowed = action === 'acknowledge' ? mayAcknowledgeFindings(role, position) : mayWriteFindings(role, position);
    if (!allowed) {
      return {
        refused: position === 'WALL' ? 'the wall display is read-only'
          : action === 'acknowledge' ? 'only FLIGHT or the instructor may confirm a finding' : 'only ANALYSIS or the instructor may write or withdraw a finding',
        report: { kind: 'authority_refused', level: 'caution', target: null, source: `${role} at ${position}`, text: `Tried ${action ? `the finding action ${action}` : 'a finding action'} without the authority` },
      };
    }
    if (!action) return { refused: 'bad arguments' };

    if (action === 'add') {
      const title = readText(m.title, 'title', MAX_FINDING_TITLE);
      if ('refused' in title) return title;
      const text = readText(m.text, 'text', MAX_FINDING_TEXT);
      if ('refused' in text) return text;
      const period = readPeriod(m.period);
      if (period === undefined) return { refused: 'the period needs a start and a later end' };
      const channels = readChannels(m.channels);
      if (!channels) return { refused: `name at most ${MAX_FINDING_CHANNELS} channels` };
      if (this.rows.length >= MAX_FINDINGS) return { refused: `this session already has ${MAX_FINDINGS} findings` };
      const finding: Finding = { id: this.nextId++, atMs: this.now(), ...by, title: title.text, text: text.text, target: selected, period, channels, acknowledged: null, withdrawn: null };
      this.rows.push(finding);
      return { entry: { action, id: finding.id, ...by, title: title.text, text: text.text } };
    }

    const at = this.rows.findIndex((f) => f.id === m.id);
    if (at < 0) return { refused: 'there is no such finding' };
    const finding = this.rows[at];
    if (finding.withdrawn) return { refused: `finding ${finding.id} is withdrawn` };
    if (action === 'acknowledge') {
      if (finding.acknowledged) return { refused: `finding ${finding.id} is already confirmed` };
      this.rows[at] = { ...finding, acknowledged: { atMs: this.now(), ...by } };
      return { entry: { action, id: finding.id, ...by } };
    }
    const reason = readText(m.reason, 'reason', MAX_FINDING_REASON);
    if ('refused' in reason) return reason;
    this.rows[at] = { ...finding, withdrawn: { atMs: this.now(), ...by, reason: reason.text } };
    return { entry: { action, id: finding.id, ...by, text: reason.text } };
  }
}

/** Undefined: not a period. */
function readPeriod(v: unknown): Finding['period'] | undefined {
  if (v === undefined || v === null) return null;
  const { fromMs, toMs } = v as Record<string, unknown>;
  // The limit is that of a date, which the pages show.
  const time = (x: unknown): x is number => typeof x === 'number' && Math.abs(x) <= 8.64e15;
  return time(fromMs) && time(toMs) && fromMs < toMs ? { fromMs, toMs } : undefined;
}
function readChannels(v: unknown): string[] | null {
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((c) => typeof c === 'string' && /^\w[\w.-]{0,59}$/.test(c))) return null;
  const channels = [...new Set<string>(v)];
  return channels.length <= MAX_FINDING_CHANNELS ? channels : null;
}
