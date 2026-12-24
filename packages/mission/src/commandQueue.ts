/**
 * Commands of one target that wait for contact. The queue sends them in order through Commanding, one at a time, and every command is
 * checked when it is queued and again when it goes out. After a failure it sends nothing until an operator decides.
 */
import type { ClientMessage, CommandAttempt, CommandQueuePause, CommandQueueView, CommandRecord, ConsolePosition, QueuedCommand, Role } from './api';
import { reasonText } from './commanding';
import type { CommandHeader, CommandLink, CommandRequest, CommandSet, Commanding } from './commanding';
import { onlyObserves } from './positions';
import { NO_RESPONSE_MS } from './systems/timeline';

export type QueueMessage = Extract<ClientMessage, { type: 'command_queue' }>;

export interface QueueHost {
  /** The time for records. */
  now(): number;
  /** Milliseconds for waits. It never goes back. */
  clock(): number;
  link(): CommandLink;
  /** A live state of the spacecraft came in lately on the present connection. Nothing goes out without it. */
  fresh(): boolean;
  /** Why the link can not take this command now although there is contact, or null. The queue waits for it; a command sent anyway would be refused and stop the queue. */
  linkWait?(opcode: number, args: CommandRecord['args']): string | null;
  /** When, in time of `clock`, the spacecraft last sent something that belongs to this command, for one that takes long; null when nothing did. */
  progressAt?(rec: CommandRecord): number | null;
  /** Something to log. The snapshot already contains it. */
  event(detail: QueueEvent): void;
}

/** A queue action for the log. A command goes by its name; one of the instructor's is not named. */
export interface QueueEvent {
  action: QueueMessage['action'] | 'send' | 'expire' | 'done';
  /** The console that acted; for what the queue did by itself, the one that queued the command. */
  role: Role;
  position: ConsolePosition;
  /** True when the queue acted by itself. */
  auto?: boolean;
  id?: number;
  name?: string;
  args?: Record<string, number>;
  commandId?: number | null;
  reason?: string | null;
  /** Why the action was refused, and which rule refused it. */
  refused?: string;
  rule?: CommandAttempt['rule'];
  [more: string]: unknown;
}

/** An entry with the console message it came from, which is read again when the command goes out. */
export interface StoredEntry extends QueuedCommand { message: ClientMessage }
export interface QueueSnapshot { entries: StoredEntry[]; paused: CommandQueuePause | null; nextId: number }

export const QUEUE_SIZE = 30;
/** Longest time an entry may wait before it expires. */
export const MAX_EXPIRY_S = 7 * 86_400;

interface Refusal { rule?: CommandAttempt['rule']; reason: string }
type Detail = Partial<QueueEvent>;
const no = (reason: string, rule?: CommandAttempt['rule']): Refusal => ({ reason, ...(rule ? { rule } : {}) });

export class CommandQueue<C extends CommandHeader> {
  private entries: StoredEntry[];
  private paused: CommandQueuePause | null;
  private nextId: number;
  /** The command whose answer an earlier server waited for, until the pause is logged. */
  private interrupted: StoredEntry | null = null;
  /** The last change of the record of the command that is out, and when the queue saw it. */
  private heard = { change: '', at: 0 };

  constructor(private readonly set: CommandSet<C>, private readonly commanding: Commanding<C>, private readonly host: QueueHost, saved?: QueueSnapshot) {
    const s = structuredClone(saved);
    this.entries = s?.entries ?? []; this.paused = s?.paused ?? null; this.nextId = s?.nextId ?? 1;
    const head = this.entries[0];
    if (head?.state !== 'sent') return;
    // The server can stop between sending a command and noting its number; the command log has it.
    head.commandId ??= commanding.records.findLast((r) => r.name === head.name && r.issuedAtMs >= head.sentAtMs!)?.commandId ?? null;
    this.stopAt(head, 'unanswered', 'was waiting for its answer when the server stopped');
    this.interrupted = head;
  }
  snapshot(): QueueSnapshot { return structuredClone({ entries: this.entries, paused: this.paused, nextId: this.nextId }); }

  view(): CommandQueueView {
    return structuredClone({ entries: this.entries.map(({ message: _, ...shown }) => shown), max: QUEUE_SIZE, paused: this.paused, waitingFor: this.waitingFor() });
  }

  /** Carry out a console's queue message. Returns why not, or null when done. */
  act(role: Role, position: ConsolePosition, m: QueueMessage): string | null {
    // a command that failed can have got its answer since
    this.followAnswer();
    const detail: Detail = {};
    const refusal = this.apply(role, position, m, detail);
    this.host.event({ action: m.action, role, position, ...detail, ...(refusal ? { refused: refusal.reason, ...(refusal.rule ? { rule: refusal.rule } : {}) } : {}) });
    return refusal?.reason ?? null;
  }

  /** The host calls this a few times a second: take in answers, drop what expired, and send the next command when it may go. */
  tick() {
    if (this.interrupted) { const e = this.interrupted; this.interrupted = null; this.byItself('pause', e, { reason: e.reason }); }
    this.followAnswer();
    this.dropExpired();
    const head = this.entries[0];
    if (!head || this.paused || head.state === 'sent' || this.blocked(head)) return;
    this.send(head);
  }

  // ---------- what a console asks for ----------
  private apply(role: Role, position: ConsolePosition, m: QueueMessage, detail: Detail): Refusal | null {
    switch (m.action) {
      case 'add': return this.add(role, position, m.command, m.expiresInS, detail);
      case 'remove': return this.remove(role, position, m.id, detail);
      case 'move': return this.move(role, position, m.id, m.to, detail);
      case 'pause': return this.pause(role, position, m.reason, detail);
      case 'resume': return this.resume(role, position, detail);
      case 'skip': return this.skip(role, position, detail);
      case 'clear': return this.clear(role, position, detail);
      default: return no('bad arguments', 'arguments');
    }
  }

  private add(role: Role, position: ConsolePosition, command: ClientMessage, expiresInS: number | undefined, detail: Detail): Refusal | null {
    const req = command && typeof command === 'object' ? this.set.read(command) : null;
    if (!req) return no('not a command', 'arguments');
    const { opcode, name, args } = req;
    if (this.set.instructorOps.has(opcode)) { detail.name = 'instructor command'; return no('instructor commands cannot be queued', role === 'instructor' ? 'target' : 'authority'); }
    Object.assign(detail, { name, args });
    const refusal = this.addRefusal(role, position, req, expiresInS);
    if (refusal) return refusal;
    const now = this.host.now();
    // An override is a decision about the hold in force now, so it is not kept for later.
    const { holdOverride: _, ...message } = structuredClone(command) as ClientMessage & { holdOverride?: string };
    const entry: StoredEntry = {
      id: this.nextId++, name, args, role, position, queuedAtMs: now, expiresAtMs: expiresInS === undefined ? null : now + expiresInS * 1000,
      state: 'queued', commandId: null, sentAtMs: null, reason: null, message,
    };
    this.entries.push(entry);
    Object.assign(detail, { id: entry.id, expiresAtMs: entry.expiresAtMs });
    return null;
  }
  /** The rules of a direct command in the same order. Contact is not one of them: waiting for it is what the queue is for. */
  private addRefusal(role: Role, position: ConsolePosition, req: CommandRequest<C>, expiresInS: number | undefined): Refusal | null {
    const authority = req.authority(role, position); if (authority) return no(authority, 'authority');
    if (req.badArguments || (expiresInS !== undefined && !(Number.isFinite(expiresInS) && expiresInS > 0 && expiresInS <= MAX_EXPIRY_S))) return no('bad arguments', 'arguments');
    if (req.unconfirmed) return no('hazardous command needs the typed confirmation', 'confirmation');
    const held = this.commanding.holdRefusal(req.opcode, req.args); if (held) return no(held, 'hold');
    const { disabled } = this.host.link(); if (disabled) return no(disabled, 'target');
    return this.entries.length >= QUEUE_SIZE ? no(`the queue is full (${QUEUE_SIZE} commands)`) : null;
  }

  private remove(role: Role, position: ConsolePosition, id: number, detail: Detail): Refusal | null {
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) return no('no such command in the queue');
    this.describe(entry, detail);
    const refusal = this.authority(role, position, [entry]) ?? this.fixed(entry);
    if (refusal) return refusal;
    this.entries = this.entries.filter((e) => e !== entry);
    return null;
  }

  /** `to` is the place in the queue, from 0. */
  private move(role: Role, position: ConsolePosition, id: number, to: number, detail: Detail): Refusal | null {
    const from = this.entries.findIndex((e) => e.id === id);
    if (from < 0) return no('no such command in the queue');
    const entry = this.entries[from];
    this.describe(entry, detail); Object.assign(detail, { from, to });
    if (!Number.isInteger(to) || to < 0 || to >= this.entries.length) return no('bad arguments', 'arguments');
    // moving one command changes when the ones it passes go out
    const refusal = this.authority(role, position, this.entries.slice(Math.min(from, to), Math.max(from, to) + 1)) ?? this.fixed(entry) ?? this.fixed(this.entries[to]);
    if (refusal) return refusal;
    this.entries.splice(from, 1); this.entries.splice(to, 0, entry);
    return null;
  }

  private pause(role: Role, position: ConsolePosition, reason: unknown, detail: Detail): Refusal | null {
    detail.reason = reasonText(reason) || null;
    if (onlyObserves(role, position)) return no(`the ${position} position may not pause the queue`, 'authority');
    if (this.paused) return no('the queue is paused already');
    this.paused = { atMs: this.host.now(), reason: reasonText(reason) || 'paused by an operator', role, position };
    return null;
  }

  /** Go on. The command that failed goes out again, because an operator now says so. */
  private resume(role: Role, position: ConsolePosition, detail: Detail): Refusal | null {
    const head = this.entries[0];
    if (head) this.describe(head, detail);
    if (onlyObserves(role, position)) return no(`the ${position} position may not resume the queue`, 'authority');
    const refusal = head ? this.authority(role, position, [head]) : null;
    if (refusal) return refusal;
    if (!this.paused) return no('the queue is not paused');
    this.paused = null;
    // The spacecraft answered or never got this one, so it starts again as a new command. One without an answer keeps its number: if it
    // did arrive, the spacecraft sees a duplicate and does not act twice.
    if (head?.state === 'rejected' || head?.state === 'refused') Object.assign(head, { state: 'queued', commandId: null, sentAtMs: null, reason: null });
    return null;
  }

  /** Give up the command that failed and go on with the next. */
  private skip(role: Role, position: ConsolePosition, detail: Detail): Refusal | null {
    const head = this.entries[0];
    if (!head || head.state === 'queued' || head.state === 'sent') return no('no command failed, so there is nothing to skip');
    this.describe(head, detail);
    const refusal = this.authority(role, position, [head]);
    if (refusal) return refusal;
    this.entries.shift();
    this.endAutomaticPause();
    return null;
  }

  /** Drop every command, except one that is out and waits for its answer. */
  private clear(role: Role, position: ConsolePosition, detail: Detail): Refusal | null {
    const drop = this.entries.filter((e) => e.state !== 'sent');
    detail.count = drop.length;
    if (!drop.length) return no('there is nothing to clear');
    const refusal = this.authority(role, position, drop);
    if (refusal) return refusal;
    this.entries = this.entries.filter((e) => e.state === 'sent');
    this.endAutomaticPause();
    return null;
  }

  /** Whoever changes an entry needs the authority to send that command. */
  private authority(role: Role, position: ConsolePosition, entries: readonly StoredEntry[]): Refusal | null {
    for (const e of entries) {
      const req = this.set.read(e.message);
      const reason = req ? req.authority(role, position) : position === 'WALL' ? 'the wall display is read-only' : null;
      if (reason) return no(reason, 'authority');
    }
    return null;
  }
  /** Why this entry must stay where it is, or null. */
  private fixed(e: StoredEntry): Refusal | null {
    if (e.state === 'queued') return null;
    return no(e.state === 'sent' ? `${e.name} is waiting for its answer` : `${e.name} failed: resume, skip or clear the queue`);
  }
  /** An operator's own pause stays until somebody resumes. */
  private endAutomaticPause() { if (this.paused?.role === null) this.paused = null; }

  // ---------- what the queue does by itself ----------
  /** Why nothing may go out now, or null. A hold stops the queue at its head, whatever comes behind, unless the head is a command that is never held: SAFE. */
  private blocked(head: StoredEntry): string | null {
    const req = this.set.read(head.message);
    const refused = req ? this.commanding.holdRefusal(req.opcode, req.args) ?? this.commanding.refusal(req.opcode, head.role) : null;
    return refused ?? (this.host.fresh() ? null : 'no fresh state from the spacecraft on this connection yet') ?? (req && (this.host.linkWait?.(req.opcode, req.args) ?? null));
  }
  private waitingFor(): string | null {
    const head = this.entries[0];
    if (!head || this.paused) return null;
    return head.state === 'sent' ? `waiting for the answer to ${head.name}` : this.blocked(head);
  }

  private send(e: StoredEntry) {
    const again = e.state === 'unanswered' && e.commandId !== null;
    // Marked before it goes out: the host saves while Commanding sends, and a restart must not send it a second time.
    Object.assign(e, { state: 'sent', sentAtMs: this.host.now(), reason: null });
    if (again) {
      const r = this.commanding.resend(e.role, e.commandId!, e.position);
      if (!r) return this.fail(e, 'unanswered', 'cannot be sent again, the command log no longer has it');
      if (r.refused) return this.fail(e, 'unanswered', `was not sent again: ${r.refused}`);
    } else {
      e.commandId = null;
      const rec = this.commanding.issue(e.role, e.message, { position: e.position });
      e.commandId = rec?.commandId ?? null;
      if (!rec || rec.stage === 'refused') return this.fail(e, 'refused', `was refused: ${rec?.reason ?? 'not a command'}`);
    }
    this.hears(e);
    this.byItself('send', e, again ? { resend: true } : {});
  }

  /** Starts the wait anew when the command went out or its record changed. After a restart the first look does. */
  private hears(e: StoredEntry) {
    const rec = e.commandId === null ? undefined : this.commanding.find(e.commandId), change = `${e.commandId} ${e.sentAtMs} ${rec?.stage} ${rec?.updatedAtMs}`;
    if (this.heard.change !== change) this.heard = { change, at: this.host.clock() };
  }
  /** What became of the command that went out, also when the answer comes after the queue gave up on it. */
  private followAnswer() {
    const head = this.entries[0];
    if (!head || (head.state !== 'sent' && head.state !== 'unanswered')) return;
    const rec = head.commandId === null ? undefined : this.commanding.find(head.commandId);
    if (rec?.stage === 'completed') {
      this.entries.shift();
      if (head.state === 'unanswered' && this.paused?.role === null) this.paused.reason = `${head.name} was answered late`;
      this.byItself('done', head);
    } else if (rec?.stage === 'rejected') {
      this.fail(head, 'rejected', `was rejected${rec.reason && rec.reason !== 'NONE' ? ` (${rec.reason})` : ''}`);
    } else if (head.state === 'sent') {
      this.hears(head);
      if (this.host.clock() - Math.max(this.heard.at, (rec && this.host.progressAt?.(rec)) ?? 0) > NO_RESPONSE_MS) this.fail(head, 'unanswered', `got no ${rec?.stage === 'accepted' ? 'final ' : ''}answer in ${NO_RESPONSE_MS / 1000} s`);
    }
  }

  /** A command that failed stays until an operator decides, so only the ones still to be sent expire. */
  private dropExpired() {
    const now = this.host.now();
    const expired = this.entries.filter((e) => e.expiresAtMs !== null && now >= e.expiresAtMs && (e.state === 'queued' || (e.state === 'unanswered' && !this.paused)));
    if (!expired.length) return;
    this.entries = this.entries.filter((e) => !expired.includes(e));
    for (const e of expired) this.byItself('expire', e, { reason: `not sent before ${new Date(e.expiresAtMs!).toISOString()}` });
  }

  private fail(e: StoredEntry, state: 'unanswered' | 'rejected' | 'refused', what: string) {
    this.stopAt(e, state, what);
    this.byItself('pause', e, { reason: e.reason });
  }
  private stopAt(e: StoredEntry, state: StoredEntry['state'], what: string) {
    e.state = state; e.reason = `${e.name} ${what}`;
    if (!this.paused || this.paused.role === null) this.paused = { atMs: this.host.now(), reason: e.reason, role: null, position: null };
  }

  private describe(e: StoredEntry, detail: Detail) { Object.assign(detail, { id: e.id, name: e.name, args: e.args, commandId: e.commandId }); }
  private byItself(action: QueueEvent['action'], e: StoredEntry, more: Detail = {}) {
    const detail: Detail = {}; this.describe(e, detail);
    this.host.event({ action, role: e.role, position: e.position, auto: true, ...detail, ...more });
  }
}
