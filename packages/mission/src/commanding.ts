/**
 * Commanding for one target: numbers and records each command, decides whether the ground may send it, sends it through the host and
 * follows the verification that comes back. The mission passes in its command set, the host passes in the link and the clock.
 */
import type { ClientMessage, CommandRecord, ConsolePosition, Role, TargetId } from './api';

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
  inContact: boolean;
}

export interface CommandHost<C extends CommandHeader> {
  now(): number;
  /** A number no other command has, whatever its target. See CommandIds. */
  nextId(): number;
  link(): CommandLink;
  /** Last change to an accepted command before its first sending, for what depends on data the host holds. May also change rec.args. */
  prepare?(cmd: C, rec: CommandRecord): void;
  /** Puts the bytes on the link. Returning says nothing about whether the spacecraft got them. */
  send(bytes: Uint8Array, cmd: C, rec: CommandRecord): void;
  event(kind: 'command_sent' | 'command_refused', detail: Record<string, unknown>): void;
}

export interface CommandOptions {
  position?: ConsolePosition;
  /** The ground sends this command by itself, so no console authority or confirmation applies. */
  auto?: boolean;
  procedure?: CommandRecord['procedure'];
}

/** A verification from the spacecraft, in words. */
export interface VerificationReport { commandId: number; stage: string; reason: string | null; duplicate: boolean; payloadText: string | null }

export interface CommandingSnapshot<C extends CommandHeader> { records: CommandRecord[]; sent: C[]; seq: number }

/** What became of a resend: the logged command, and why it was not sent again (null when it went out). */
export interface Resend { record: CommandRecord; refused: string | null }

/** Records kept per target; the oldest goes first. */
export const COMMAND_LOG_SIZE = 200;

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

export class Commanding<C extends CommandHeader> {
  private readonly log: CommandRecord[];
  /** Every command as first sent, by id, for a resend. */
  private readonly sent: Map<number, C>;
  private seq: number;

  constructor(readonly target: TargetId, private readonly set: CommandSet<C>, private readonly host: CommandHost<C>, saved?: CommandingSnapshot<C>) {
    const s = structuredClone(saved);
    this.log = s?.records ?? []; this.sent = new Map(s?.sent.map((c) => [c.commandId, c])); this.seq = s?.seq ?? 0;
  }
  snapshot(): CommandingSnapshot<C> { return structuredClone({ records: this.log, sent: [...this.sent.values()], seq: this.seq }); }

  /** The command log, oldest first. The records are live: they change as verifications arrive. */
  get records(): readonly CommandRecord[] { return this.log; }
  find(commandId: number): CommandRecord | undefined { return this.log.find((r) => r.commandId === commandId); }

  /** Why the target may not get this command now, or null when it may. Who asks matters only for instructor commands. */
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
   * confirmation, then the target. A refused command is logged with its reason. Null when the message is not a command.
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
      sentBy: role, sentAt: position, stages: [{ stage: 'sent', t: now }], ...(o.procedure ? { procedure: o.procedure } : {}),
    };
    const refuse = (o.auto ? null : req.authority(role, position))
      ?? (req.badArguments ? 'bad arguments' : null)
      ?? (req.unconfirmed && !o.auto ? 'hazardous command needs the typed confirmation' : null)
      ?? this.refusal(opcode, role);
    this.append(rec);
    if (refuse) {
      rec.stage = 'refused'; rec.reason = refuse; rec.stages.push({ stage: 'refused', t: this.host.now(), reason: refuse });
      this.host.event('command_refused', { name: rec.name, reason: refuse, auto: rec.auto });
      return rec;
    }
    const cmd = req.packet({ seq: this.nextSeq(), utcMs: now, commandId: rec.commandId });
    this.host.prepare?.(cmd, rec);
    this.sent.set(rec.commandId, cmd);
    this.transmit(cmd, rec);
    return rec;
  }

  /** Send a logged command again: same id and content, new sequence count. Null when there is nothing to send again. */
  resend(role: Role, commandId: number, position: ConsolePosition = 'FLIGHT'): Resend | null {
    const rec = this.find(commandId);
    const cmd = this.sent.get(commandId);
    if (!rec || !cmd) return null;
    const refuse = this.set.resendAuthority(rec, role, position) ?? this.refusal(rec.opcode, role);
    if (refuse) { this.host.event('command_refused', { name: rec.name, reason: refuse, resend: true }); return { record: rec, refused: refuse }; }
    this.transmit({ ...cmd, seq: this.nextSeq() }, rec);
    return { record: rec, refused: null };
  }

  /** Put a verification in the log. A command this ground did not issue gets a record of its own. The host logs the event. */
  verify(v: VerificationReport): CommandRecord {
    const now = this.host.now();
    let rec = this.find(v.commandId);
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

  /** Add to the log. A command whose record left the log cannot be sent again, so its copy goes too. */
  private append(rec: CommandRecord) {
    this.log.push(rec);
    if (this.log.length > COMMAND_LOG_SIZE) this.sent.delete(this.log.shift()!.commandId);
  }

  private nextSeq(): number { const n = this.seq; this.seq = (n + 1) % this.set.sequenceCounts; return n; }

  private transmit(cmd: C, rec: CommandRecord) {
    this.host.send(this.set.encode(cmd), cmd, rec);
    rec.sends++;
    this.host.event('command_sent', { commandId: rec.commandId, name: rec.name, args: rec.args, sends: rec.sends, auto: rec.auto, role: rec.sentBy, position: rec.sentAt });
  }
}
