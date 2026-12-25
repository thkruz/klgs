import type { AttemptPlan, CommandPlansView, CommandRecord, ConsolePosition, PlanCommandResult, Role } from '@klgs/mission/api';
import { CommandPlans, checkAgainstPlan } from '@klgs/mission/commandPlan';
import type { CommandPlan, CommandPlansSnapshot, PassWindow, PlanResult } from '@klgs/mission/commandPlan';
import type { CommandHeader, CommandSet } from '@klgs/mission/commanding';

/** Passes without a plan in the state message. */
const COMING = 10;

export interface PassPlansSnapshot extends CommandPlansSnapshot {
  /** When each planned pass was at its last prediction, the planned commands that were tried in it, and what became of them. */
  known: ({ passId: string } & Known)[];
  /** Missing in older files, where a plan stopped nothing. */
  enforced?: boolean;
  /** The commands whose planned command was tried again as a new command. Older files have them with the passes. */
  replaced?: number[];
}
export interface PassPlansHost {
  /** Mission time, the time the passes are predicted in. It is not the time of this computer when the schedule runs faster. */
  now(): number;
  /** The predicted passes, oldest first. */
  windows(): PassWindow[];
  /** The command log entry, or undefined when it is not there (anymore). */
  record?(commandId: number): Pick<CommandRecord, 'stage' | 'reason' | 'link' | 'sends'> | undefined;
}
export interface Pass extends PassWindow { id: string }
/**
 * [sent] has every id that was tried. [results] is missing in older files. [earlier] has the tries from before a new schedule or time cleared
 * the results: each is replaced as soon as its planned command goes out again.
 */
interface Known { window: PassWindow; sent: number[]; results?: PlanCommandResult[]; earlier?: { id: number; commandId: number }[] }

const copy = (k: Known): Known => ({ window: { ...k.window }, sent: [...k.sent], results: k.results?.map((r) => ({ ...r })) ?? [], ...(k.earlier?.length ? { earlier: k.earlier.map((e) => ({ ...e })) } : {}) });
/** Nothing counts as sent anymore. */
const cleared = (k: Known): Known => ({ window: k.window, sent: [], results: [], earlier: [...(k.earlier ?? []), ...(k.results ?? []).map(({ id, commandId }) => ({ id, commandId }))] });
/** The planned commands that count as sent. */
const counted = (k: Known | undefined): number[] => k?.sent.filter((id) => !k.results?.some((r) => r.id === id && (r.result === 'rejected' || r.result === 'failed'))) ?? [];

/** What the record says now, after what it said before. */
function resultNow(before: PlanCommandResult['result'], rec: NonNullable<ReturnType<NonNullable<PassPlansHost['record']>>>): PlanCommandResult['result'] {
  const answered = before === 'accepted' || before === 'completed';
  // A duplicate repeats the final stage, so a rejection stands. A completion that the ground already saw is final.
  if (rec.stage === 'rejected') return before === 'completed' && rec.reason === 'DUPLICATE' ? before : 'rejected';
  // A saved command log can be older than the saved plan, and no answer takes a rejection back.
  if (before === 'rejected' && rec.stage === 'sent') return before;
  if (rec.stage === 'completed' || before === 'completed') return 'completed';
  if (rec.stage === 'accepted' || answered) return 'accepted';
  // After a resend an earlier copy can have gone out, so only a first send is known to have failed.
  return rec.link?.state === 'not-sent' && rec.sends <= 1 ? 'failed' : 'sent';
}

type Outcome = { sent: number[]; results: PlanCommandResult[]; complete: boolean };

/** The command plans of one target, with an id for each predicted pass that stays when a new prediction moves the pass. */
export class PassPlans<C extends CommandHeader> {
  private readonly plans: CommandPlans<C>;
  private readonly known: Map<string, Known>;
  /** For the whole session: a command number is never used twice, so neither a new schedule nor a new time makes such a command free again. */
  private readonly replaced: Set<number>;
  /** During a pass, only commands of its approved plan may go out. */
  enforced: boolean;

  constructor(set: CommandSet<C>, private readonly host: PassPlansHost, saved?: PassPlansSnapshot) {
    this.enforced = saved?.enforced ?? false;
    this.known = new Map(saved?.known.map((k) => [k.passId, copy(k)]));
    this.replaced = new Set(saved?.replaced ?? saved?.known.flatMap((k) => (k as { replaced?: number[] }).replaced ?? []));
    this.plans = new CommandPlans(set, { now: () => host.now(), pass: (id) => this.passes().find((p) => p.id === id) ?? null }, saved);
  }
  snapshot(): PassPlansSnapshot {
    this.refresh();
    return { ...this.plans.snapshot(), known: [...this.known].map(([passId, k]) => ({ passId, ...copy(k) })), enforced: this.enforced, replaced: [...this.replaced] };
  }

  /** Takes over what the command log says now, and tells whether that changed a result. A command that left the log keeps its last one. */
  refresh(): boolean {
    let changed = false;
    for (const k of this.known.values()) for (const r of k.results ?? []) {
      const rec = this.host.record?.(r.commandId), now = rec ? resultNow(r.result, rec) : r.result;
      changed ||= now !== r.result; r.result = now;
    }
    return changed;
  }

  /** Every pass in the schedule, oldest first, also those that are over or have no plan. */
  passes(): Pass[] {
    const windows = this.host.windows(), ids = new Map<PassWindow, string>(), used = new Set(this.known.keys()), matched = new Set<string>();
    const common = windows.flatMap((w) => [...this.known].map(([id, k]) => ({ w, id, ms: Math.min(w.endMs, k.window.endMs) - Math.max(w.startMs, k.window.startMs) })));
    // The pair with the most time in common goes first.
    for (const { w, id } of common.filter((c) => c.ms > 0).sort((a, b) => b.ms - a.ms)) if (!ids.has(w) && !matched.has(id)) { ids.set(w, id); matched.add(id); }
    return windows.map((w) => {
      const start = `pass-${new Date(w.startMs).toISOString().slice(0, 16).replace(/[-:]/g, '')}Z`;
      let id = ids.get(w) ?? start;
      if (!ids.has(w)) for (let n = 2; used.has(id); n++) id = `${start}-${n}`;
      used.add(id);
      return { id, startMs: w.startMs, endMs: w.endMs };
    });
  }

  act(role: Role, position: ConsolePosition, message: unknown): PlanResult {
    const r = this.plans.act(role, position, message);
    if ('change' in r) for (const { id, startMs, endMs } of this.passes()) {
      if (this.plans.view(id)) this.known.set(id, { ...this.known.get(id), window: { startMs, endMs }, sent: this.known.get(id)?.sent ?? [], results: this.known.get(id)?.results ?? [] });
    }
    return r;
  }

  /**
   * Compares a command that goes out now with the plan in force, and counts a planned one as sent. Null when no pass is on or its plan is
   * not approved. It stops nothing, see `refusal`.
   */
  sent(command: { name: string; args: Record<string, number> }, commandId?: number): AttemptPlan | null {
    const found = this.compare(command, this.passNow());
    if (found && 'id' in found) {
      const k = this.known.get(found.passId)!;
      k.sent = [...k.sent.filter((id) => id !== found.id), found.id];
      if (commandId !== undefined) for (const r of [...(k.earlier ?? []), ...(k.results ?? [])]) if (r.id === found.id && r.commandId !== commandId) this.replaced.add(r.commandId);
      if (commandId !== undefined) k.earlier = k.earlier?.filter((r) => r.id !== found.id);
      if (commandId !== undefined) k.results = [...(k.results ?? []).filter((r) => r.id !== found.id), { id: found.id, commandId, result: 'sent' }];
    }
    return found;
  }

  /** Why the plan stops this command now, or null. Outside a pass there is no plan to follow. */
  refusal(command: { name: string; args: Record<string, number> }): string | null {
    const pass = this.enforced ? this.passNow() : undefined;
    if (!pass) return null;
    const found = this.compare(command, pass);
    if (!found) return 'only planned commands may go out, and this pass has no approved plan';
    return 'reason' in found ? `only planned commands may go out: ${found.reason}` : null;
  }

  /** Why a command may not be sent again, or null: its planned command has gone on as another command. */
  resendRefusal(commandId: number): string | null {
    return this.replaced.has(commandId) ? 'this planned command was tried again as a new command' : null;
  }

  private passNow(): Pass | undefined { const atMs = this.host.now(); return this.passes().find((p) => p.startMs <= atMs && atMs <= p.endMs); }
  private compare(command: { name: string; args: Record<string, number> }, pass: Pass | undefined): AttemptPlan | null {
    const revision = pass && this.plans.inForce(pass.id), known = pass && this.known.get(pass.id);
    if (!revision || !known) return null;
    this.refresh();
    const found = checkAgainstPlan(revision, { ...command, atMs: this.host.now() }, counted(known)), of = { passId: pass.id, revision: revision.revision };
    return 'reason' in found ? { ...of, reason: found.reason } : { ...of, id: found.planned.id };
  }

  /**
   * A schedule went up, and mission time starts again with it. Returns the plans whose pass is no longer in it: they are gone from here.
   * [timeMoved]: the schedule only moves the clock, and every plan stays.
   */
  scheduleSent(timeMoved = false): CommandPlan[] {
    const passes = this.passes(), gone: CommandPlan[] = [];
    for (const passId of this.plans.passIds()) {
      const pass = passes.find((p) => p.id === passId);
      if (timeMoved) { this.moved(passId, pass); continue; }
      if (pass) { this.known.set(passId, { ...cleared(this.known.get(passId) ?? { window: pass, sent: [] }), window: { startMs: pass.startMs, endMs: pass.endMs } }); continue; }
      const plan = this.plans.archive(passId);
      if (plan) gone.push(plan);
      this.known.delete(passId);
    }
    return gone;
  }

  /**
   * Only the time moved, on the same orbit: a pass that is not in the new schedule can come back with the next move, so its plan stays.
   * What went out in a pass counts again as not sent only when the clock is back before that pass.
   */
  private moved(passId: string, pass: Pass | undefined): void {
    const known = this.known.get(passId); if (!known) return;
    // The schedule can start inside a pass and then holds only the rest of it.
    if (pass) known.window = { startMs: Math.min(pass.startMs, known.window.startMs), endMs: Math.max(pass.endMs, known.window.endMs) };
    if (this.host.now() < known.window.startMs) this.known.set(passId, cleared(known));
  }

  /** A plan with its whole record, the planned commands that count as sent, and what became of each tried one. */
  plan(passId: string): (CommandPlan & Outcome) | null {
    this.refresh();
    const p = this.plans.view(passId);
    return p && { ...p, ...this.outcome(passId) };
  }
  private outcome(passId: string): Outcome {
    const k = this.known.get(passId), results = k?.results?.map((r) => ({ ...r })) ?? [];
    const planned = this.plans.inForce(passId)?.commands.filter((c) => !c.cancelled) ?? [];
    return { sent: counted(k), results, complete: planned.length > 0 && planned.every((c) => results.some((r) => r.id === c.id && r.result === 'completed')) };
  }

  view(): CommandPlansView {
    const nowMs = this.host.now();
    let coming = 0;
    this.refresh();
    return {
      nowMs, enforced: this.enforced,
      passes: this.passes().flatMap((pass): CommandPlansView['passes'] => {
        const p = this.plans.view(pass.id);
        if (!p) return pass.endMs >= nowMs && coming++ < COMING ? [{ ...pass, plan: null }] : [];
        const was = this.plans.inForce(pass.id)?.pass;
        return [{ ...pass, plan: {
          changes: p.changes.length, draftNumber: p.draftNumber, inForce: p.inForce, ...this.outcome(pass.id),
          moved: !!was && (was.startMs !== pass.startMs || was.endMs !== pass.endMs),
        } }];
      }),
    };
  }
}

/** The passes in an uploaded schedule, in mission time. A pass that the schedule starts or ends in is cut there. */
export function scheduleWindows(s: { startUtcMs: number; validForS: number; initial: { contact: boolean }; events: { tS: number; kind: string }[] }): PassWindow[] {
  const out: PassWindow[] = [], at = (tS: number) => s.startUtcMs + tS * 1000;
  let from: number | null = s.initial.contact ? 0 : null;
  for (const e of s.events) {
    if (e.kind === 'AOS') from ??= e.tS;
    else if (e.kind === 'LOS' && from !== null) { out.push({ startMs: at(from), endMs: at(e.tS) }); from = null; }
  }
  if (from !== null && from < s.validForS) out.push({ startMs: at(from), endMs: at(s.validForS) });
  return out;
}
