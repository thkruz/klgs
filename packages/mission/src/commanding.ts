/**
 * Commanding for one target: numbers and records each command, decides whether the ground may send it, sends it through the host and
 * follows the verification that comes back. The mission passes in its command set, the host passes in the link and the clock.
 */
import type { AttemptPlan, ClientMessage, CommandAttempt, CommandHold, CommandRecord, ConsolePosition, Role, TargetId } from './api';
import { mayHoldCommands, mayOverrideHold } from './positions';

/** What commanding itself puts in every command. The mission's own command type adds its fields. */
export interface CommandHeader { seq: number; utcMs: number; commandId: number }

/** A console message read as a command, before the ground decided whether to send it. */
export interface CommandRequest<C extends CommandHeader> {
  opcode: number;
  name: string;
  /** Arguments as the command log shows them. */
  args: Record<string, number>;
  /** An argument is missing or out of range. */
  badArguments: boolean;
  /** The console must say that the operator typed the confirmation, and it did not. */
  unconfirmed: boolean;
  /** Why this console may not send the command, or null when it may. */
  authority(role: Role, position: ConsolePosition): string | null;
  packet(header: CommandHeader): C;
}

/** What a mission says about its commands. */
export interface CommandSet<C extends CommandHeader> {
  /** Reads a console message; null when it is not a command of this mission. */
  read(m: ClientMessage): CommandRequest<C> | null;
  /** Why this console may not send a logged command again, or null when it may. */
  resendAuthority(rec: CommandRecord, role: Role, position: ConsolePosition): string | null;
  /** A command that a hold never stops, because it makes the spacecraft safe. */
  neverHeld(opcode: number, args: Record<string, number>): boolean;
  encode(cmd: C): Uint8Array;
  /** Commands that act on the simulator: for the instructor only, and allowed without contact. */
  instructorOps: ReadonlySet<number>;
  /** Sequence counts run from 0 to one below this number. */
  sequenceCounts: number;
}

export type LinkMode = 'MISSION' | 'ENGINEERING';

/** What the host knows about the target now. */
export interface CommandLink {
  /** Why this target never takes a command (a recording, a receiver), or null. */
  disabled: string | null;
  connected: boolean;
  linkMode: LinkMode;
  /** The craft hears a command now: it says that it is in contact, or it always listens and a station sees it. */
  inContact: boolean;
}

export interface CommandHost<C extends CommandHeader> {
  now(): number;
  /** A number no other command has, whatever its target. See CommandIds. */
  nextId(): number;
  link(): CommandLink;
  /** Last change to an accepted command before its first sending, for what depends on data the host holds. May also change rec.args. */
  prepare?(cmd: C, rec: CommandRecord): void;
  /** Why the plan of the pass stops this command, or null. Asked before the first sending only. */
  planRefusal?(rec: CommandRecord): string | null;
  /** Why the space link can not take this command now, or null. */
  linkRefusal?(rec: CommandRecord): string | null;
  /** Why no command but SAFE can go. It comes before the contact, because nobody can wait for a contact that needs a repair first. */
  linkBlocked?(rec: CommandRecord): string | null;
  /** Why the plan stops this command from going out again, or null. */
  resendRefusal?(rec: CommandRecord): string | null;
  /** Compares a command that just went out for the first time with the plan. The answer goes in the log. */
  planned?(rec: CommandRecord): AttemptPlan | null;
  /** Puts the bytes on the link. Returning says nothing about whether the spacecraft got them. */
  send(bytes: Uint8Array, cmd: C, rec: CommandRecord): void;
  /** Something to log. The snapshot already contains it. */
  event(kind: 'command_sent' | 'command_refused' | 'command_hold', detail: Record<string, unknown>): void;
}

export interface CommandOptions {
  position?: ConsolePosition;
  /** The ground sends this command by itself, so no console authority or confirmation applies. */
  auto?: boolean;
  procedure?: CommandRecord['procedure'];
  /** Past COP-1. */
  expedited?: boolean;
  /** Why this command must go out although commands are on hold. */
  holdOverride?: string;
}

/** A verification from the spacecraft, in words. */
export interface VerificationReport { commandId: number; stage: string; reason: string | null; duplicate: boolean; payloadText: string | null }

export interface CommandingSnapshot<C extends CommandHeader> {
  records: CommandRecord[]; sent: C[]; seq: number;
  /** Absent in a snapshot from before these existed. */
  attempts?: CommandAttempt[]; hold?: CommandHold | null;
  /** Instructor commands that left the log: id, opcode and name. */
  dropped?: [number, number, string][];
}

/** Who tries to send, and how. */
type Attempter = Pick<CommandAttempt, 'role' | 'position' | 'resend' | 'holdOverride'>;

type Rule = NonNullable<CommandAttempt['rule']>;
interface Refusal { rule: Rule; reason: string }
/** The first rule that has a reason to refuse. */
function first(rules: [Rule, string | null | undefined][]): Refusal | null {
  for (const [rule, reason] of rules) if (reason) return { rule, reason };
  return null;
}

/** What became of a resend: the logged command, and why it was not sent again (null when it went out). */
export interface Resend { record: CommandRecord; refused: string | null }

/**
 * Records, and attempts, kept per target; the oldest goes first. What the instructor does to the simulator is counted apart, with the same
 * limit, so that it pushes nothing of the operators out.
 */
export const COMMAND_LOG_SIZE = 200;
/** Instructor commands that left the log and are still known, so that a late answer is not taken for a command of nobody. */
const DROPPED_KEPT = 5000;
/** Longest reason kept for a hold or an override. */
export const REASON_LENGTH = 200;
export const reasonText = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, REASON_LENGTH) : '');

/**
 * Command ids. They stay unique across restarts, because the spacecraft remembers the last ones it saw: the first id follows from the
 * start time, with room for 16 commands a second.
 */
export class CommandIds {
  private value: number;
  constructor(startMs: number, epochMs = Date.UTC(2026, 0, 1)) { this.value = (Math.floor((startMs - epochMs) / 1000) * 16) >>> 0; }
  next(): number { return this.value++ >>> 0; }
  /** The number the next id follows from, for a host that saves it. */
  get upcoming(): number { return this.value; }
  /** Never go back below a saved `upcoming`, whatever the clock says after a restart. */
  skipTo(saved: number) { this.value = Math.max(this.value, saved); }
}

/**
 * The attempts as an operator console may see them, newest first. What the instructor did to the simulator is left out. An operator who
 * tried an instructor command stays in the list, but not which command: an operator must not learn what the instructor can break.
 */
export function operatorAudit(attempts: readonly CommandAttempt[], max = 100): CommandAttempt[] {
  return attempts.filter((a) => a.role === 'operator' || a.channel === 'operator').slice(-max).reverse()
    .map((a) => (a.channel === 'instructor' ? { ...a, name: 'instructor command', args: {} } : a));
}

const instructorRecord = (r: CommandRecord): boolean => r.channel === 'instructor' && r.sentBy === 'instructor';
/** Takes out the oldest entry of one kind when there are more of it than the log holds, and returns it. */
function dropOldest<T>(list: T[], instructor: boolean, isInstructor: (x: T) => boolean): T | undefined {
  let count = 0, oldest = -1;
  for (let i = list.length - 1; i >= 0; i--) if (isInstructor(list[i]) === instructor) { count++; oldest = i; }
  return count > COMMAND_LOG_SIZE ? list.splice(oldest, 1)[0] : undefined;
}

export class Commanding<C extends CommandHeader> {
  private readonly log: CommandRecord[];
  /** Every command as first sent, by id, for a resend. */
  private readonly sent: Map<number, C>;
  private seq: number;
  private readonly tries: CommandAttempt[];
  private held: CommandHold | null;
  /** Instructor commands that left the log, oldest first. */
  private readonly dropped = new Map<number, CommandRecord>();

  constructor(readonly target: TargetId, private readonly set: CommandSet<C>, private readonly host: CommandHost<C>, saved?: CommandingSnapshot<C>) {
    const s = structuredClone(saved);
    this.log = s?.records ?? []; this.sent = new Map(s?.sent.map((c) => [c.commandId, c])); this.seq = s?.seq ?? 0;
    this.tries = s?.attempts ?? []; this.held = s?.hold ?? null;
    for (const [commandId, opcode, name] of s?.dropped ?? []) this.dropped.set(commandId, {
      commandId, opcode, name, args: {}, channel: 'instructor', target, issuedAtMs: 0, stage: 'sent', reason: null, duplicate: false, sends: 1,
      payloadText: null, updatedAtMs: 0, sentBy: 'instructor', sentAt: 'FLIGHT', stages: [],
    });
  }
  snapshot(): CommandingSnapshot<C> {
    const dropped = [...this.dropped.values()].map((r): [number, number, string] => [r.commandId, r.opcode, r.name]);
    return structuredClone({ records: this.log, sent: [...this.sent.values()], seq: this.seq, attempts: this.tries, hold: this.held, ...(dropped.length ? { dropped } : {}) });
  }

  /** The command log, oldest first. The records are live: they change as verifications arrive. */
  get records(): readonly CommandRecord[] { return this.log; }
  /** Every try to send a command, oldest first. */
  get attempts(): readonly CommandAttempt[] { return this.tries; }
  get hold(): CommandHold | null { return this.held; }
  find(commandId: number): CommandRecord | undefined { return this.log.find((r) => r.commandId === commandId); }
  /** Also an instructor command that left the log. */
  record(commandId: number): CommandRecord | undefined { return this.find(commandId) ?? this.dropped.get(commandId); }
  /** An instructor command that the instructor sent, also one that left the log. */
  fromInstructor(commandId: number): boolean {
    const rec = this.find(commandId);
    return rec ? instructorRecord(rec) : this.dropped.has(commandId);
  }

  /** Stop commands to this target. Returns why not, or null when done. A hold in force gets the new reason. */
  placeHold(role: Role, position: ConsolePosition, reason: unknown): string | null {
    if (!mayHoldCommands(role, position)) return 'only the CYBER position or the instructor may hold commands';
    const { disabled } = this.host.link();
    if (disabled) return disabled;
    const text = reasonText(reason);
    if (!text) return 'a command hold needs a reason';
    this.held = { placedAtMs: this.host.now(), role, position, reason: text };
    this.host.event('command_hold', { action: 'place', role, position, reason: text });
    return null;
  }
  /** Allow commands again. Returns why not, or null when done. */
  liftHold(role: Role, position: ConsolePosition, reason?: unknown): string | null {
    if (!mayHoldCommands(role, position)) return 'only the CYBER position or the instructor may lift a command hold';
    if (!this.held) return 'commands are not on hold';
    this.held = null;
    this.host.event('command_hold', { action: 'lift', role, position, reason: reasonText(reason) || null });
    return null;
  }

  /** Why the hold stops this command, or null when it does not. */
  holdRefusal(opcode: number, args: Record<string, number>): string | null {
    if (!this.held || this.set.instructorOps.has(opcode) || this.set.neverHeld(opcode, args)) return null;
    return `commands are on hold (${this.held.position}: ${this.held.reason})`;
  }
  /** The hold and a console's wish to send through it: a refusal, the reason of a valid override, or neither. */
  private passHold(opcode: number, args: Record<string, number>, role: Role, position: ConsolePosition, override: unknown): { refused?: string; override?: string } {
    const refused = this.holdRefusal(opcode, args);
    const why = reasonText(override);
    if (!refused || !why) return refused ? { refused } : {};
    return mayOverrideHold(role, position) ? { override: why } : { refused: 'only the FLIGHT position or the instructor may override a command hold' };
  }

  /** Why the target may not get this command now, or null when it may. The hold is separate, see holdRefusal. Who asks matters only for instructor commands. */
  refusal(opcode: number, role: Role): string | null {
    const link = this.host.link();
    if (link.disabled) return link.disabled;
    if (!link.connected) return 'target not connected';
    if (this.set.instructorOps.has(opcode)) return role === 'instructor' ? null : 'instructor command';
    if (link.linkMode === 'MISSION' && !link.inContact) return 'no contact (ground refused, MISSION link mode)';
    return null;
  }

  /**
   * Log a console message as a command and send it unless a rule refuses it. The first reason counts: authority, arguments,
   * confirmation, the command hold, the target, then the plan of the pass. A refused command is logged with its reason. Null when the message is not a command.
   */
  issue(role: Role, m: ClientMessage, o: CommandOptions = {}): CommandRecord | null {
    const req = this.set.read(m);
    if (!req) return null;
    const { opcode, args } = req;
    const position = o.position ?? 'FLIGHT';
    const now = this.host.now();
    const rec: CommandRecord = {
      commandId: this.host.nextId(), name: req.name, opcode, args, channel: this.set.instructorOps.has(opcode) ? 'instructor' : 'operator',
      target: this.target, issuedAtMs: now, stage: 'sent', reason: null, duplicate: false, sends: 0, payloadText: null, updatedAtMs: now, auto: o.auto ? true : undefined,
      sentBy: role, sentAt: position, stages: [{ stage: 'sent', t: now }], ...(o.procedure ? { procedure: o.procedure } : {}), ...(o.expedited ? { expedited: true } : {}),
    };
    const hold = this.passHold(opcode, args, role, position, o.holdOverride);
    const refuse = first([
      ['authority', o.auto ? null : req.authority(role, position)],
      ['arguments', req.badArguments ? 'bad arguments' : null],
      ['confirmation', req.unconfirmed && !o.auto ? 'hazardous command needs the typed confirmation' : null],
      ['hold', hold.refused], ['target', this.host.linkBlocked?.(rec)], this.targetRule(opcode, role), ['target', this.host.linkRefusal?.(rec)],
      ['plan', o.auto || this.set.instructorOps.has(opcode) || this.set.neverHeld(opcode, args) ? null : this.host.planRefusal?.(rec)]]);
    this.append(rec);
    const attempt = { role, position, resend: false, holdOverride: hold.override };
    if (refuse) {
      rec.stage = 'refused'; rec.reason = refuse.reason; rec.stages.push({ stage: 'refused', t: this.host.now(), reason: refuse.reason });
      this.attempted(rec, attempt, refuse);
      return rec;
    }
    const cmd = req.packet({ seq: this.nextSeq(), utcMs: now, commandId: rec.commandId });
    this.host.prepare?.(cmd, rec);
    this.sent.set(rec.commandId, cmd);
    this.transmit(cmd, rec, attempt);
    return rec;
  }

  /** Send a logged command again: same id and content, new sequence count. Null when there is nothing to send again. */
  resend(role: Role, commandId: number, position: ConsolePosition = 'FLIGHT', holdOverride?: string): Resend | null {
    const rec = this.find(commandId);
    const cmd = this.sent.get(commandId);
    if (!rec || !cmd) return null;
    const hold = this.passHold(rec.opcode, rec.args, role, position, holdOverride);
    const attempt = { role, position, resend: true, holdOverride: hold.override };
    const refuse = first([['authority', this.set.resendAuthority(rec, role, position)], ['hold', hold.refused], ['target', this.host.linkBlocked?.(rec)], this.targetRule(rec.opcode, role), ['target', this.host.linkRefusal?.(rec)],
      ['plan', this.set.neverHeld(rec.opcode, rec.args) ? null : this.host.resendRefusal?.(rec)]]);
    if (refuse) { this.attempted(rec, attempt, refuse); return { record: rec, refused: refuse.reason }; }
    this.transmit({ ...cmd, seq: this.nextSeq() }, rec, attempt);
    return { record: rec, refused: null };
  }

  /** Put a verification in the log. A command this ground did not issue gets a record of its own. The host logs the event. */
  verify(v: VerificationReport): CommandRecord {
    const now = this.host.now();
    // An instructor command that left the log is answered, but does not come back into it.
    let rec = this.record(v.commandId);
    if (!rec) {
      rec = {
        commandId: v.commandId, name: '(not issued by this ground)', opcode: 0, args: {}, channel: 'operator', target: this.target, issuedAtMs: now, stage: 'sent', reason: null,
        duplicate: false, sends: 0, payloadText: null, updatedAtMs: now, sentBy: 'operator', sentAt: 'FLIGHT', stages: [{ stage: 'sent', t: now }],
      };
      this.append(rec);
    }
    rec.stage = v.stage; rec.reason = v.reason; rec.updatedAtMs = now;
    rec.stages.push({ stage: v.stage, t: now, reason: v.reason });
    if (v.duplicate) rec.duplicate = true;
    if (v.payloadText !== null) rec.payloadText = v.payloadText;
    return rec;
  }

  /** What the space link knows about the transport of a command. The stage stays: only the spacecraft can say what it did. */
  transported(commandId: number, state: NonNullable<CommandRecord['link']>['state'], text: string | null) {
    const rec = this.find(commandId);
    // A second copy of the command, or a purge after its confirmation, changes nothing about the first one.
    if (!rec || (rec.link?.state === 'confirmed' && state !== 'confirmed')) return;
    // That a second copy did not go out takes nothing back either: the first may have reached the craft.
    if (state === 'not-sent' && rec.sends <= 1 && (rec.link?.state === 'sent' || rec.link?.state === 'unknown')) return;
    rec.link = { state, text, atMs: this.host.now() };
    rec.updatedAtMs = rec.link.atMs;
  }

  /** Add to the log. A command whose record left the log cannot be sent again, so its copy goes too. */
  private append(rec: CommandRecord) {
    this.log.push(rec);
    const gone = dropOldest(this.log, instructorRecord(rec), instructorRecord);
    if (!gone) return;
    this.sent.delete(gone.commandId);
    if (!instructorRecord(gone)) return;
    this.dropped.set(gone.commandId, gone);
    if (this.dropped.size > DROPPED_KEPT) this.dropped.delete(this.dropped.keys().next().value!);
  }

  private nextSeq(): number { const n = this.seq; this.seq = (n + 1) % this.set.sequenceCounts; return n; }

  /** The refusal by the target as a rule. An instructor command for somebody else is a matter of authority. */
  private targetRule(opcode: number, role: Role): [Rule, string | null] {
    return [this.set.instructorOps.has(opcode) && role !== 'instructor' ? 'authority' : 'target', this.refusal(opcode, role)];
  }

  /** Log one try, as a row and as an event. */
  private attempted(rec: CommandRecord, by: Attempter, refused: Refusal | null) {
    const { commandId, name } = rec; const args = { ...rec.args };
    const { role, position, resend, holdOverride } = by;
    const own = resend ? {} : { ...(rec.auto ? { auto: true } : {}), ...(rec.procedure ? { procedure: rec.procedure } : {}) };
    const why = holdOverride && !refused ? { holdOverride } : {};
    const plan = refused || resend ? null : this.host.planned?.(rec) ?? null, compared = plan ? { plan } : {};
    this.tries.push({ atMs: this.host.now(), commandId, name, args, channel: rec.channel, resend, role, position, ...own, outcome: refused ? 'refused' : 'sent', reason: refused?.reason ?? null, ...(refused ? { rule: refused.rule } : {}), ...why, ...compared });
    const mine = (a: CommandAttempt) => a.channel === 'instructor' && a.role === 'instructor';
    dropOldest(this.tries, mine(this.tries.at(-1)!), mine);
    this.host.event(refused ? 'command_refused' : 'command_sent', { commandId, name, args, ...(refused ? { reason: refused.reason } : { sends: rec.sends }), ...(resend ? { resend } : {}), ...own, role, position, ...why, ...compared });
  }

  private transmit(cmd: C, rec: CommandRecord, by: Attempter) {
    this.host.send(this.set.encode(cmd), cmd, rec);
    rec.sends++;
    this.attempted(rec, by, null);
  }
}
