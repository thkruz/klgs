import type { AttemptPlan, CommandPlansView, ConsolePosition, Role } from '@klgs/mission/api';
import { CommandPlans, checkAgainstPlan } from '@klgs/mission/commandPlan';
import type { CommandPlan, CommandPlansSnapshot, PassWindow, PlanResult } from '@klgs/mission/commandPlan';
import type { CommandHeader, CommandSet } from '@klgs/mission/commanding';

/** Passes without a plan in the state message. */
const COMING = 10;

export interface PassPlansSnapshot extends CommandPlansSnapshot {
  /** When each planned pass was at its last prediction, and the planned commands that went out in it. */
  known: { passId: string; window: PassWindow; sent: number[] }[];
}
export interface PassPlansHost {
  /** Mission time, the time the passes are predicted in. It is not the time of this computer when the schedule runs faster. */
  now(): number;
  /** The predicted passes, oldest first. */
  windows(): PassWindow[];
}
export interface Pass extends PassWindow { id: string }

/** The command plans of one target, with an id for each predicted pass that stays when a new prediction moves the pass. */
export class PassPlans<C extends CommandHeader> {
  private readonly plans: CommandPlans<C>;
  private readonly known: Map<string, { window: PassWindow; sent: number[] }>;

  constructor(set: CommandSet<C>, private readonly host: PassPlansHost, saved?: PassPlansSnapshot) {
    this.known = new Map(saved?.known.map((k) => [k.passId, { window: { ...k.window }, sent: [...k.sent] }]));
    this.plans = new CommandPlans(set, { now: () => host.now(), pass: (id) => this.passes().find((p) => p.id === id) ?? null }, saved);
  }
  snapshot(): PassPlansSnapshot {
    return { ...this.plans.snapshot(), known: [...this.known].map(([passId, k]) => ({ passId, window: { ...k.window }, sent: [...k.sent] })) };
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
      if (this.plans.view(id)) this.known.set(id, { window: { startMs, endMs }, sent: this.known.get(id)?.sent ?? [] });
    }
    return r;
  }

  /**
   * Compares a command that goes out now with the plan in force, and counts a planned one as sent. Null when no pass is on or its plan is
   * not approved. It stops nothing.
   */
  sent(command: { name: string; args: Record<string, number> }): AttemptPlan | null {
    const atMs = this.host.now(), pass = this.passes().find((p) => p.startMs <= atMs && atMs <= p.endMs);
    const revision = pass && this.plans.inForce(pass.id), known = pass && this.known.get(pass.id);
    if (!revision || !known) return null;
    const found = checkAgainstPlan(revision, { ...command, atMs }, known.sent), of = { passId: pass.id, revision: revision.revision };
    if ('reason' in found) return { ...of, reason: found.reason };
    known.sent.push(found.planned.id);
    return { ...of, id: found.planned.id };
  }

  /** A schedule went up, and mission time starts again with it. Returns the plans whose pass is no longer in it: they are gone from here. */
  scheduleSent(): CommandPlan[] {
    const passes = this.passes(), gone: CommandPlan[] = [];
    for (const passId of this.plans.passIds()) {
      const pass = passes.find((p) => p.id === passId);
      if (pass) { this.known.set(passId, { window: { startMs: pass.startMs, endMs: pass.endMs }, sent: [] }); continue; }
      const plan = this.plans.archive(passId);
      if (plan) gone.push(plan);
      this.known.delete(passId);
    }
    return gone;
  }

  /** A plan with its whole record, and the planned commands that went out. */
  plan(passId: string): (CommandPlan & { sent: number[] }) | null {
    const p = this.plans.view(passId);
    return p && { ...p, sent: [...this.known.get(passId)?.sent ?? []] };
  }

  view(): CommandPlansView {
    const nowMs = this.host.now();
    let coming = 0;
    return {
      nowMs,
      passes: this.passes().flatMap((pass): CommandPlansView['passes'] => {
        const p = this.plans.view(pass.id);
        if (!p) return pass.endMs >= nowMs && coming++ < COMING ? [{ ...pass, plan: null }] : [];
        const was = this.plans.inForce(pass.id)?.pass;
        return [{ ...pass, plan: {
          changes: p.changes.length, draftNumber: p.draftNumber, inForce: p.inForce, sent: [...this.known.get(pass.id)?.sent ?? []],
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
