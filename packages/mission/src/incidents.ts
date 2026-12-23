/**
 * Shared security incidents: CYBER and the instructor gather security events under a title, the team adds notes and a finding closes it.
 * An incident is a record only and changes nothing else. A change replaces the incident object, so a view taken earlier stays as it was.
 */
import { MAX_INCIDENTS, MAX_INCIDENT_EVENTS, MAX_INCIDENT_FINDING, MAX_INCIDENT_NOTE, MAX_INCIDENT_NOTES, MAX_INCIDENT_TITLE } from './api';
import type { ConsolePosition, Incident, Role, SecurityEvent, TargetId } from './api';
import { mayManageIncidents, mayNoteIncidents } from './positions';
import type { SecurityReport } from './security';

export interface IncidentsSnapshot { incidents: Incident[]; nextId: number }

/** What the session's event log records of one change. */
export interface IncidentLogEntry {
  action: 'open' | 'note' | 'link' | 'close';
  id: number;
  role: Role;
  position: ConsolePosition;
  /** The title, note or finding. */
  text?: string;
  eventIds?: number[];
}

/** A change, or why there is none. `report` is for the security log: set when the console lacks the authority. */
export type IncidentResult = { entry: IncidentLogEntry } | { refused: string; report?: SecurityReport };

const ACTIONS = ['open', 'note', 'link', 'close'] as const;

export class Incidents {
  /** Oldest first. */
  private readonly rows: Incident[];
  private nextId: number;
  constructor(private readonly now: () => number, saved?: IncidentsSnapshot) {
    const s = structuredClone(saved);
    this.rows = s?.incidents ?? []; this.nextId = s?.nextId ?? 1;
  }
  snapshot(): IncidentsSnapshot { return structuredClone({ incidents: this.rows, nextId: this.nextId }); }
  /** Newest first. */
  view(): Incident[] { return [...this.rows].reverse(); }

  /**
   * One incident message. It comes from a socket, so every field is checked, and a refused message changes nothing.
   * `visible` are the security events this console may see; `selected` is the target of an incident opened without events.
   */
  act(role: Role, position: ConsolePosition, message: object, visible: SecurityEvent[], selected: TargetId | null): IncidentResult {
    const m = message as Record<string, unknown>;
    const action = ACTIONS.find((a) => a === m.action);
    const allowed = action === 'note' ? mayNoteIncidents(role, position) : mayManageIncidents(role, position);
    if (!allowed) {
      return {
        refused: position === 'WALL' ? 'the wall display is read-only'
          : action === 'note' ? 'only CYBER, FLIGHT or the instructor may add a note to an incident' : 'only CYBER or the instructor may open, link or close an incident',
        report: { kind: 'authority_refused', level: 'caution', target: null, source: `${role} at ${position}`, text: `Tried ${action ? `the incident action ${action}` : 'an incident action'} without the authority` },
      };
    }
    if (!action) return { refused: 'bad arguments' };
    const by = { role, position };

    if (action === 'open') {
      const title = readText(m.title, 'title', MAX_INCIDENT_TITLE);
      if ('refused' in title) return title;
      const found = m.eventIds === undefined ? { events: [] } : readEvents(m.eventIds, visible);
      if ('refused' in found) return found;
      if (this.rows.length >= MAX_INCIDENTS) return { refused: `this session already has ${MAX_INCIDENTS} incidents` };
      const incident: Incident = { id: this.nextId++, openedAtMs: this.now(), openedBy: by, title: title.text, target: targetOf(found.events, selected), events: found.events, notes: [], closed: null };
      this.rows.push(incident);
      return { entry: { action, id: incident.id, ...by, text: title.text, eventIds: found.events.map((e) => e.id) } };
    }

    const at = this.rows.findIndex((i) => i.id === m.id);
    if (at < 0) return { refused: 'there is no such incident' };
    const incident = this.rows[at];
    if (incident.closed) return { refused: `incident ${incident.id} is closed` };

    if (action === 'note') {
      const note = readText(m.text, 'note', MAX_INCIDENT_NOTE);
      if ('refused' in note) return note;
      if (incident.notes.length >= MAX_INCIDENT_NOTES) return { refused: `incident ${incident.id} already has ${MAX_INCIDENT_NOTES} notes` };
      this.rows[at] = { ...incident, notes: [...incident.notes, { atMs: this.now(), ...by, text: note.text }] };
      return { entry: { action, id: incident.id, ...by, text: note.text } };
    }
    if (action === 'link') {
      // an event linked before stays as it was copied, even when the log no longer shows it
      const found = readEvents(m.eventIds, [...incident.events, ...visible]);
      if ('refused' in found) return found;
      if (!found.events.length) return { refused: 'name at least one security event' };
      const added = found.events.filter((e) => !incident.events.some((have) => have.id === e.id));
      if (incident.events.length + added.length > MAX_INCIDENT_EVENTS) return { refused: `an incident holds at most ${MAX_INCIDENT_EVENTS} events` };
      const events = [...incident.events, ...added];
      this.rows[at] = { ...incident, events, target: targetOf(events, incident.target) };
      return { entry: { action, id: incident.id, ...by, eventIds: found.events.map((e) => e.id) } };
    }
    const finding = readText(m.finding, 'finding', MAX_INCIDENT_FINDING);
    if ('refused' in finding) return finding;
    this.rows[at] = { ...incident, closed: { atMs: this.now(), ...by, finding: finding.text } };
    return { entry: { action, id: incident.id, ...by, text: finding.text } };
  }
}

function readText(v: unknown, what: string, max: number): { text: string } | { refused: string } {
  const text = typeof v === 'string' ? v.trim() : '';
  if (!text) return { refused: `the ${what} is empty` };
  return text.length > max ? { refused: `the ${what} is longer than ${max} characters` } : { text };
}

/** Copies of the named events, each once, in the order named; all of them or none. */
function readEvents(v: unknown, from: SecurityEvent[]): { events: SecurityEvent[] } | { refused: string } {
  if (!Array.isArray(v)) return { refused: 'bad arguments' };
  if (v.length > MAX_INCIDENT_EVENTS) return { refused: `an incident holds at most ${MAX_INCIDENT_EVENTS} events` };
  const events: SecurityEvent[] = [];
  for (const id of new Set<unknown>(v)) {
    const e = from.find((x) => x.id === id);
    if (!e) return { refused: 'there is no such security event' };
    events.push({ ...e });
  }
  return { events };
}

/** The one target of the events, null when they differ, and `without` when there are none. */
function targetOf(events: SecurityEvent[], without: TargetId | null): TargetId | null {
  if (!events.length) return without;
  return events.every((e) => e.target === events[0].target) ? events[0].target : null;
}
