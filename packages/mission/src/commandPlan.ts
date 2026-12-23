/**
 * The command plan of each pass: which commands may go out and when. The team edits a draft and the flight director approves it as a
 * numbered revision. Only the last revision is in force, so a change to the draft has no effect before it is approved too.
 *
 * Every change is kept with who made it, and with the command before and after it. At a limit a change is refused; nothing is dropped.
 * The plan itself sends and stops nothing: `checkAgainstPlan` tells whoever sends or carries a command whether the plan has it.
 */
import type { ClientMessage, ConsolePosition, Role } from './api';
import { reasonText } from './commanding';
import type { CommandHeader, CommandRequest, CommandSet } from './commanding';
import { mayApprovePlans } from './positions';
import type { SecurityReport } from './security';

export const MAX_PLANS = 100;
export const MAX_PLAN_COMMANDS = 50;
/** Changes and approvals of one plan. */
export const MAX_PLAN_CHANGES = 500;

export interface PlanActor { role: Role; position: ConsolePosition }
export interface PassWindow { startMs: number; endMs: number }

/** One command that may go out once, from `startMs` to `endMs` (included). */
export interface PlannedCommand {
  id: number;
  name: string;
  args: Record<string, number>;
  startMs: number;
  endMs: number;
  /** It stays in the plan, but may not go out. */
  cancelled: boolean;
}

export type PlanAction = 'create' | 'change' | 'cancel' | 'delete' | 'approve' | 'withdraw';

export interface PlanChange extends PlanActor {
  /** From 1, without gaps, for each plan. */
  number: number;
  atMs: number;
  action: PlanAction;
  /** The command, for a change to one. Null where it did not exist. */
  before?: PlannedCommand | null;
  after?: PlannedCommand | null;
  reason?: string;
  /** The revision that was approved or withdrawn. */
  revision?: number;
}

export interface PlanRevision {
  /** From 1. */
  revision: number;
  approvedAtMs: number;
  approvedBy: PlanActor;
  /** The approver's own position and role also changed the plan since the revision before. */
  ownChanges: boolean;
  /** The pass as it was planned at the approval. */
  pass: PassWindow;
  commands: PlannedCommand[];
  /** Number of the last change in it. */
  upTo: number;
}

export interface CommandPlan {
  passId: string;
  /** The commands as the team edits them, by start time. */
  draft: PlannedCommand[];
  /** Number of the last change to the draft. An approval names it, so nobody approves a change they did not see. */
  draftNumber: number;
  /** Number of the revision in force, or null. */
  inForce: number | null;
  /** Oldest first. */
  revisions: PlanRevision[];
  changes: PlanChange[];
}

/** What a console asks for. It comes from a socket, so every field is checked. */
export type PlanMessage = { passId: string } & (
  | { action: 'create'; command: ClientMessage; startMs: number; endMs: number }
  /** Whatever is left out stays as it is. */
  | { action: 'change'; id: number; command?: ClientMessage; startMs?: number; endMs?: number }
  | { action: 'cancel'; id: number; reason: string }
  | { action: 'delete'; id: number; reason?: string }
  | { action: 'approve'; draftNumber: number }
  /** Takes the revision in force out of force at once. */
  | { action: 'withdraw'; reason: string }
);

export type PlanResult = { change: PlanChange } | { refused: string; report?: SecurityReport };

interface StoredPlan extends CommandPlan {
  /** The console message of each command in the draft. It says who may change that command. */
  messages: Record<number, ClientMessage>;
  nextId: number;
}
export interface CommandPlansSnapshot { plans: StoredPlan[] }

export interface PlanHost {
  now(): number;
  /** When the pass is, or null when there is no such pass. */
  pass(passId: string): PassWindow | null;
}

class Refusal extends Error {
  constructor(message: string, readonly authority = false) { super(message); }
}
const ACTIONS: readonly PlanAction[] = ['create', 'change', 'cancel', 'delete', 'approve', 'withdraw'];
/** Changes that stay free for a withdrawal, so a full plan can still be taken out of force. */
const KEPT_FREE = 1;

export class CommandPlans<C extends CommandHeader> {
  private readonly plans: StoredPlan[];

  constructor(private readonly set: CommandSet<C>, private readonly host: PlanHost, saved?: CommandPlansSnapshot) {
    this.plans = structuredClone(saved?.plans) ?? [];
  }
  snapshot(): CommandPlansSnapshot { return structuredClone({ plans: this.plans }); }

  /** The plan of a pass, or null when nobody made one. */
  view(passId: string): CommandPlan | null {
    const p = this.find(passId);
    if (!p) return null;
    const { messages: _, nextId: __, ...shown } = p;
    return structuredClone(shown);
  }
  passIds(): string[] { return this.plans.map((p) => p.passId); }

  /** The revision in force for a pass, or null. */
  inForce(passId: string): PlanRevision | null {
    const p = this.find(passId);
    return structuredClone(p?.revisions.find((r) => r.revision === p.inForce)) ?? null;
  }

  /** Carries out a message. A refused one changes nothing; `report` is for the security log when the console lacks the authority. */
  act(role: Role, position: ConsolePosition, message: unknown): PlanResult {
    const m = (message && typeof message === 'object' ? message : {}) as Record<string, unknown>;
    const action = ACTIONS.find((a) => a === m.action);
    try {
      if (position === 'WALL') throw new Refusal('the wall display is read-only', true);
      if (!action || typeof m.passId !== 'string') throw new Refusal('bad arguments');
      return { change: structuredClone(this.apply({ role, position }, action, m.passId, m)) };
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      if (!e.authority) return { refused: e.message };
      const text = `Tried ${action ? `the command plan action ${action}` : 'a command plan action'} without the authority`;
      return { refused: e.message, report: { kind: 'authority_refused', level: 'caution', target: null, source: `${role} at ${position}`, text } };
    }
  }

  private find(passId: string): StoredPlan | undefined { return this.plans.find((p) => p.passId === passId); }

  private apply(by: PlanActor, action: PlanAction, passId: string, m: Record<string, unknown>): PlanChange {
    const decides = action === 'approve' || action === 'withdraw';
    if (decides && !mayApprovePlans(by.role, by.position)) throw new Refusal(`only FLIGHT or the instructor may ${action} a command plan`, true);
    const existing = this.find(passId);

    if (action === 'withdraw') {
      if (!existing || existing.inForce === null) throw new Refusal('no command plan is in force for this pass');
      const change = this.note(existing, by, { action, reason: needReason(m.reason), revision: existing.inForce });
      existing.inForce = null;
      return change;
    }

    const pass = this.host.pass(passId), now = this.host.now();
    if (!pass) throw new Refusal('there is no such pass');
    if (now > pass.endMs) throw new Refusal('the pass is over');

    if (action === 'create') {
      const { req, message } = this.read(by, m.command), window = readWindow(m.startMs, m.endMs, pass);
      if (!existing && this.plans.length >= MAX_PLANS) throw new Refusal(`there are already ${MAX_PLANS} command plans`);
      if (existing && existing.draft.length >= MAX_PLAN_COMMANDS) throw new Refusal(`a command plan holds at most ${MAX_PLAN_COMMANDS} commands`);
      const plan: StoredPlan = existing ?? { passId, draft: [], draftNumber: 0, inForce: null, revisions: [], changes: [], messages: {}, nextId: 1 };
      this.checkRoom(plan);
      if (!existing) this.plans.push(plan);
      const after: PlannedCommand = { id: plan.nextId++, name: req.name, args: { ...req.args }, ...window, cancelled: false };
      return this.edit(plan, by, action, null, after, message);
    }

    if (!existing) throw new Refusal('this pass has no command plan');
    if (action === 'approve') return this.approve(existing, by, m.draftNumber, pass, now);

    const before = existing.draft.find((c) => c.id === m.id);
    if (!before) throw new Refusal('there is no such command in the plan');
    this.read(by, existing.messages[before.id]);
    if (action === 'delete') return this.edit(existing, by, action, before, null, undefined, reasonText(m.reason));
    if (before.cancelled) throw new Refusal('this command is cancelled');
    if (action === 'cancel') return this.edit(existing, by, action, before, { ...before, cancelled: true }, undefined, needReason(m.reason));

    const next = m.command === undefined ? null : this.read(by, m.command);
    const window = readWindow(m.startMs ?? before.startMs, m.endMs ?? before.endMs, pass);
    const after: PlannedCommand = { ...before, ...(next ? { name: next.req.name, args: { ...next.req.args } } : {}), ...window };
    if (sameCommand(before, after) && before.startMs === after.startMs && before.endMs === after.endMs) throw new Refusal('nothing changes');
    return this.edit(existing, by, action, before, after, next?.message);
  }

  private approve(p: StoredPlan, by: PlanActor, draftNumber: unknown, pass: PassWindow, now: number): PlanChange {
    if (draftNumber !== p.draftNumber) throw new Refusal('the draft changed since you saw it: read it again');
    const last = p.revisions.at(-1);
    if (last && p.inForce === last.revision && last.upTo === p.draftNumber && last.pass.startMs === pass.startMs && last.pass.endMs === pass.endMs) throw new Refusal(`revision ${last.revision} is in force and nothing changed since`);
    // The prediction of the pass can have moved since a command was planned.
    const outside = p.draft.find((c) => !c.cancelled && (c.startMs < pass.startMs || c.endMs > pass.endMs));
    if (outside) throw new Refusal(`command ${outside.id} (${outside.name}) is outside the pass`);
    const revision = (last?.revision ?? 0) + 1;
    const ownChanges = p.changes.some((c) => c.number > (last?.upTo ?? 0) && (c.before !== undefined || c.after !== undefined) && c.role === by.role && c.position === by.position);
    const change = this.note(p, by, { action: 'approve', revision });
    p.revisions.push({ revision, approvedAtMs: now, approvedBy: by, ownChanges, pass: { startMs: pass.startMs, endMs: pass.endMs }, commands: structuredClone(p.draft), upTo: p.draftNumber });
    p.inForce = revision;
    return change;
  }

  /** Reads a command that this console may send. */
  private read(by: PlanActor, command: unknown): { req: CommandRequest<C>; message: ClientMessage } {
    const req = command && typeof command === 'object' ? this.set.read(command as ClientMessage) : null;
    if (!req) throw new Refusal('not a command');
    if (this.set.instructorOps.has(req.opcode)) throw new Refusal('instructor commands cannot be planned', by.role !== 'instructor');
    const authority = req.authority(by.role, by.position);
    if (authority) throw new Refusal(authority, true);
    if (req.badArguments) throw new Refusal('bad arguments');
    if (req.unconfirmed) throw new Refusal('hazardous command needs the typed confirmation');
    // An override is a decision about the hold in force now, so it is not kept for later.
    const { holdOverride: _, ...message } = structuredClone(command) as ClientMessage & { holdOverride?: string };
    return { req, message };
  }

  private edit(p: StoredPlan, by: PlanActor, action: PlanAction, before: PlannedCommand | null, after: PlannedCommand | null, message?: ClientMessage, reason?: string): PlanChange {
    const change = this.note(p, by, { action, before, after, ...(reason ? { reason } : {}) }), { id } = (after ?? before)!;
    p.draft = [...p.draft.filter((c) => c.id !== id), ...(after ? [after] : [])].sort((a, b) => a.startMs - b.startMs || a.id - b.id);
    if (!after) delete p.messages[id]; else if (message) p.messages[id] = message;
    p.draftNumber = change.number;
    return change;
  }
  private note(p: StoredPlan, by: PlanActor, c: Omit<PlanChange, 'number' | 'atMs' | keyof PlanActor>): PlanChange {
    if (c.action !== 'withdraw') this.checkRoom(p);
    const change: PlanChange = { number: p.changes.length + 1, atMs: this.host.now(), ...by, ...structuredClone(c) };
    p.changes.push(change);
    return change;
  }
  private checkRoom(p: StoredPlan): void {
    if (p.changes.length >= MAX_PLAN_CHANGES - KEPT_FREE) throw new Refusal(`a command plan takes at most ${MAX_PLAN_CHANGES} changes`);
  }
}

function needReason(v: unknown): string {
  const text = reasonText(v);
  if (!text) throw new Refusal('a reason is needed');
  return text;
}
function readWindow(startMs: unknown, endMs: unknown, pass: PassWindow): PassWindow {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || (startMs as number) > (endMs as number)) throw new Refusal('bad arguments');
  if ((startMs as number) < pass.startMs || (endMs as number) > pass.endMs) throw new Refusal('the time is outside the pass');
  return { startMs: startMs as number, endMs: endMs as number };
}
function sameCommand(a: Pick<PlannedCommand, 'name' | 'args'>, b: Pick<PlannedCommand, 'name' | 'args'>): boolean {
  const keys = Object.keys(a.args);
  return a.name === b.name && keys.length === Object.keys(b.args).length && keys.every((k) => Object.hasOwn(b.args, k) && a.args[k] === b.args[k]);
}

export type PlanCheck = { planned: PlannedCommand } | { reason: 'no approved plan' | 'not in the plan' | 'other arguments' | 'cancelled' | 'already sent' | 'too early' | 'too late' };

/**
 * Looks for a command in an approved revision. `sent` has the ids of the planned commands that went out before, because each may go once.
 * It gives an opinion only. A command that makes the spacecraft safe must go out whatever the plan says: see `CommandSet.neverHeld`.
 */
export function checkAgainstPlan(plan: PlanRevision | null, command: { name: string; args: Record<string, number>; atMs: number }, sent: readonly number[] = []): PlanCheck {
  if (!plan) return { reason: 'no approved plan' };
  const named = plan.commands.filter((c) => c.name === command.name);
  if (!named.length) return { reason: 'not in the plan' };
  const same = named.filter((c) => sameCommand(c, command));
  if (!same.length) return { reason: 'other arguments' };
  const active = same.filter((c) => !c.cancelled);
  if (!active.length) return { reason: 'cancelled' };
  const open = active.filter((c) => !sent.includes(c.id));
  if (!open.length) return { reason: 'already sent' };
  // The one that ends first goes first, so a later one stays free for its own time.
  const now = open.filter((c) => c.startMs <= command.atMs && command.atMs <= c.endMs).sort((a, b) => a.endMs - b.endMs || a.id - b.id)[0];
  if (now) return { planned: structuredClone(now) };
  return { reason: open.some((c) => command.atMs < c.startMs) ? 'too early' : 'too late' };
}
