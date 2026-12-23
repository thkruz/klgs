/**
 * Procedure runner: executes a written procedure step by step against one target. Every position has
 * its own run on each target, beside those of the others; an instructor counts as the position where the console sits. The runs of
 * positions without commands send nothing. A run acts with the role and
 * position of the console that started it, and its commands go through Ground.command, so position authority and the hazardous
 * confirmation apply exactly as for a console command. One run at a time changes the craft, see claimOf. Time comes from the host, so tests can drive it with a fake clock and tick().
 */
import type { ClientMessage, CommandRecord, ConsolePosition, LimitState, Role } from '../api';
import { onlyObserves } from '../positions';
import { seesSecurity } from '../security';
import { conditionText, evalCondition, hazardOf, readsSecurity, showReading, stepLabel, validateProcedures } from './define';
import type { Reading, ValidateContext } from './define';
import { listReportSummaries, storedReportHasSecurity, summaryOf, writeReport } from './report';
import type { ArgValue, Procedure, ProcedureCatalogEntry, ProcedureView, Prompt, Report, ReportStep, ReportSummary, OtherRun, RunAction, Holder, RunState, RunView, Step, StepCommand, StepResult, StepView } from './types';

export interface Telemetry { fields: Record<string, Reading>; limits: Record<string, LimitState | null> }

export interface ProcHost {
  now(): number;
  /** Sends through the same path as a console command. Returns the command record, or null when nothing was issued. */
  sendCommand(role: Role, position: ConsolePosition, target: string, msg: ClientMessage, procedure: { id: string; step: number; runId: string }): CommandRecord | null;
  commandRecord(target: string, commandId: number): { stage: string; reason: string | null; text: string; payloadText: string | null; /** when the newest part of a long answer arrived */ progressAtMs?: number | null } | null;
  telemetry(target: string): Telemetry;
  event(kind: string, target: string, detail: unknown): void;
  /** Folder for the reports of this session. */
  reportDir: string;
}

interface Sub { t0: number | null; cmdId: number | null; hazardOk: boolean; confirmed: boolean; deadlineMs: number | null }
interface StepState {
  result: StepResult; startedMs: number | null; endedMs: number | null; attempts: number; seen: string | null; detail: string | null; commandIds: number[]; sub: Sub;
}
interface Run {
  /** Order of the starts. */
  seq: number; runId: string; proc: Procedure; target: string; startedBy: { role: Role; position: ConsolePosition }; startedAtMs: number; endedAtMs: number | null;
  state: RunState; index: number; steps: StepState[]; single: boolean; prompt: Prompt | null; pausedAtMs: number | null; reportId: string | null;
  /** Who stopped it from outside. Until it is let go on, its own position may only abort it. */
  heldBy: Holder | null;
  /** The hold stopped it while it was running, so the end of the hold lets it run. */
  heldRunning: boolean;
  /** What it has sent commands for, see claimOf. */
  claims: Set<Claim>;
}
type Outcome = { t: 'pass'; detail?: string; seen?: string } | { t: 'fail'; reason: string; seen?: string } | { t: 'wait'; seen?: string } | { t: 'prompt'; prompt: Prompt };

const newSub = (): Sub => ({ t0: null, cmdId: null, hazardOk: false, confirmed: false, deadlineMs: null });
const ACTIVE: RunState[] = ['running', 'paused', 'waiting-operator', 'failed'];
const isActive = (r: Run) => ACTIVE.includes(r.state);
interface Actor { role: Role; position: ConsolePosition }
/** Where the run of a position is kept. The wall display starts none. */
const slotOf = (target: string, position: ConsolePosition) => `${target} ${position}`;
/** A run that reads the link security is not there for an actor who may not see that. */
const maySee = (run: Run, a: Actor) => !readsSecurity(run.proc) || seesSecurity(a.role, a.position);
/** Who may stop the run of another position, and let it go on. */
const mayDirect = (a: Actor) => a.role === 'instructor' || a.position === 'FLIGHT';
const DIRECT: RunAction[] = ['pause', 'resume', 'abort'];
/** The commands of a run that the instructor started go out with the authority of the instructor, so an operator does not drive it. */
const owns = (run: Run, a: Actor) => a.position === run.startedBy.position && (run.startedBy.role !== 'instructor' || a.role === 'instructor');

/** A stop by FLIGHT, or by the instructor at any seat, binds the operator who runs the procedure. */
const holds = (run: Run, a: Actor) => !owns(run, a) || (a.role === 'instructor' && (run.heldBy !== null || run.startedBy.role !== 'instructor'));
/** The instructor ends every hold, FLIGHT only its own. */
const mayRelease = (run: Run, a: Actor) => a.role === 'instructor' || (a.position === 'FLIGHT' && run.heldBy === 'FLIGHT');
const HOLDER: Record<Holder, string> = { FLIGHT: 'FLIGHT', instructor: 'the instructor' };

type Claim = 'craft' | 'equipment';
/**
 * What a command changes for every other run. From its first such command to its end a run keeps the others from sending one, because its next
 * steps read what the craft reports: the newest picture, the mode. PING changes nothing, and SAFE is never kept back.
 */
const claimOf = (c: StepCommand): Claim | null =>
  c.name === 'PING' || (c.name === 'SET_MODE' && c.mode === 0) ? null : c.name === 'SET_EQUIPMENT' ? 'equipment' : 'craft';

export class ProcedureRunner {
  private procs = new Map<string, Procedure>();
  /** By slot, see slotOf. */
  private runs = new Map<string, Run>();
  private reports: { summary: ReportSummary; security: boolean }[] = [];
  private counter = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  /** Throws with every problem found when the catalogue is invalid. */
  constructor(private host: ProcHost, catalog: Procedure[], ctx: ValidateContext) {
    const errors = validateProcedures(catalog, ctx);
    if (errors.length) throw new Error(`invalid procedures:\n  ${errors.join('\n  ')}`);
    for (const p of catalog) this.procs.set(p.id, p);
    // reports written before this process started (same session folder) stay listed
    this.reports = listReportSummaries(host.reportDir, true).slice(0, 20).map((summary) => ({ summary, security: storedReportHasSecurity(host.reportDir, summary.runId) }));
  }

  /** Ticks every 200 ms. Not used by tests, which call tick() themselves. */
  startTimer() { if (!this.timer) { this.timer = setInterval(() => this.tick(), 200); this.timer.unref?.(); } }
  stopTimer() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  // ---------- catalogue ----------
  catalog(): ProcedureCatalogEntry[] {
    return [...this.procs.values()].map((p) => ({ id: p.id, title: p.title, purpose: p.purpose, position: p.position,
      steps: p.steps.map((s, i) => ({ n: i + 1, kind: s.kind, label: stepLabel(s), condition: s.kind === 'waitFor' || s.kind === 'check' ? conditionText(s.when) : null })) }));
  }

  /** A run that goes on keeps the contact open. A failed one, and runs of positions without commands, do not. */
  holdsContact(target: string): boolean {
    return this.runsOn(target).some((r) => isActive(r) && r.state !== 'failed' && !onlyObserves(r.startedBy.role, r.startedBy.position));
  }
  /** In the order of their starts. */
  private runsOn(target: string): Run[] { return [...this.runs.values()].filter((r) => r.target === target).sort((a, b) => a.seq - b.seq); }
  /** The run of the actor's position. The wall display has none and shows that of FLIGHT, else the newest one, active ones first. */
  private runFor(target: string, actor: Actor): Run | undefined {
    if (actor.position !== 'WALL') return this.runs.get(slotOf(target, actor.position));
    return this.leading(this.runsOn(target).filter((r) => maySee(r, actor)));
  }
  private leading(runs: Run[]): Run | undefined {
    const active = runs.filter(isActive);
    return active.find((r) => r.startedBy.position === 'FLIGHT') ?? active.at(-1) ?? runs.at(-1);
  }

  // ---------- control ----------
  private canControl(run: Run, action: RunAction, actor: Actor): string | null {
    const from = run.startedBy, same = actor.position === from.position;
    if (owns(run, actor)) {
      if (!run.heldBy) return null;
      const may: RunAction[] = actor.role === 'instructor' ? DIRECT : mayRelease(run, actor) ? ['resume', 'abort'] : ['abort'];
      return may.includes(action) ? null : `${HOLDER[run.heldBy]} holds this run: you may only ${may.includes('resume') ? 'resume or ' : ''}abort it`;
    }
    if (!mayDirect(actor)) return same ? 'the instructor started this run: only FLIGHT or the instructor may control it'
      : `only ${from.position === 'FLIGHT' ? '' : `${from.position}, `}FLIGHT or the instructor may control this run`;
    return DIRECT.includes(action) ? null : `${same ? 'the instructor started this run' : `the run belongs to ${from.position}`}: you may only pause, resume or abort it`;
  }

  /** Returns an error text, or null on success. */
  start(target: string, procedureId: string, actor: { role: Role; position: ConsolePosition }, opts: { singleStep?: boolean } = {}): string | null {
    if (actor.position === 'WALL') return 'the wall display is read-only';
    const proc = this.procs.get(procedureId);
    // A position without commands may run its own procedures that send nothing, and no others.
    const own = proc?.position === actor.position && proc.steps.every((s) => s.kind !== 'command');
    if (onlyObserves(actor.role, actor.position) && !own) return `the ${actor.position} position may not start ${proc ? 'this' : 'a'} procedure`;
    if (!proc) return `unknown procedure "${procedureId}"`;
    if (!seesSecurity(actor.role, actor.position) && readsSecurity(proc)) return `the ${actor.position} position does not see the link security that this procedure reads`;
    const slot = slotOf(target, actor.position), cur = this.runs.get(slot);
    if (cur && isActive(cur)) return `the ${actor.position} position already has a procedure running on ${target}${maySee(cur, actor) ? `: ${cur.proc.title}` : ''}`;
    const now = this.host.now();
    const d = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
    const runId = `${proc.id}-${d.slice(0, 8)}-${d.slice(9, 15)}-${++this.counter}`;
    const run: Run = {
      seq: this.counter, runId, proc, target, startedBy: { role: actor.role, position: actor.position }, startedAtMs: now, endedAtMs: null,
      state: opts.singleStep ? 'paused' : 'running', index: 0, single: !!opts.singleStep, prompt: null, pausedAtMs: opts.singleStep ? now : null, reportId: null, heldBy: null, heldRunning: false, claims: new Set(),
      steps: proc.steps.map(() => ({ result: 'pending' as StepResult, startedMs: null, endedMs: null, attempts: 0, seen: null, detail: null, commandIds: [], sub: newSub() })),
    };
    this.runs.set(slot, run);
    this.host.event('procedure_start', target, { runId, procedure: proc.id, role: actor.role, position: actor.position, singleStep: run.single });
    this.drive(run);
    return null;
  }

  /** Control action from a console. text carries the typed word of a hazardous command. Without a runId it is for the run of the actor's position. */
  control(target: string, action: RunAction, actor: Actor, text?: string, runId?: string): string | null {
    if (actor.position === 'WALL') return 'the wall display is read-only';
    const run = runId === undefined ? this.runFor(target, actor) : this.runsOn(target).find((r) => r.runId === runId);
    // A run that the actor may not see is not named here either.
    if (!run || !maySee(run, actor)) return runId === undefined ? `the ${actor.position} position has no procedure run on this target` : 'there is no such procedure run on this target';
    const denied = this.canControl(run, action, actor);
    if (denied) return denied;
    const now = this.host.now();
    if (action === 'dismiss') { if (isActive(run)) return 'the run is still active'; this.runs.delete(slotOf(target, run.startedBy.position)); return null; }
    if (!isActive(run)) return `the run has ended (${run.state})`;
    const st = run.steps[run.index];
    const say = (kind: string) => this.host.event(kind, target, { runId: run.runId, step: run.index + 1, role: actor.role, position: actor.position });
    if (action === 'pause' ? holds(run, actor) : action === 'resume' && (run.heldBy || !owns(run, actor))) {
      // From outside: a hold over whatever the run does, and the end of that hold. A pause of its own position stays its own.
      if (action === 'pause') {
        if (run.heldBy === 'instructor' || (run.heldBy && actor.role !== 'instructor')) return `${HOLDER[run.heldBy]} holds this run already`;
        run.heldBy = actor.role === 'instructor' ? 'instructor' : 'FLIGHT';
        if (run.state === 'running') { run.state = 'paused'; run.pausedAtMs = now; run.heldRunning = true; }
        say('procedure_pause'); return null;
      }
      if (!run.heldBy) return `${run.startedBy.position} paused this run or has not started its next step: only a hold from outside can be ended here`;
      if (!mayRelease(run, actor)) return `${HOLDER[run.heldBy]} holds this run: only the instructor may let it go on`;
      run.heldBy = null; say('procedure_resume');
      if (run.heldRunning) { run.heldRunning = false; this.shiftTimers(run, now); run.state = 'running'; this.drive(run); }
      return null;
    }
    switch (action) {
      case 'abort': say('procedure_abort'); this.finish(run, 'aborted'); return null;
      case 'pause':
        if (run.state !== 'running') return 'only a running procedure can be paused';
        run.state = 'paused'; run.pausedAtMs = now; say('procedure_pause'); return null;
      case 'resume': case 'step': {
        if (run.state !== 'paused') return 'the procedure is not paused';
        this.shiftTimers(run, now);
        run.state = 'running'; run.single = action === 'step';
        say(action === 'step' ? 'procedure_step' : 'procedure_resume');
        this.drive(run); return null;
      }
      case 'retry': {
        if (run.state === 'running') return 'the step is running';
        this.resetStep(run, st); run.prompt = null; run.state = 'running'; run.pausedAtMs = null; say('procedure_retry'); this.drive(run); return null;
      }
      case 'skip': {
        if (run.state === 'running') return 'pause the procedure before skipping a step';
        st.result = 'skipped'; st.endedMs = now; st.detail = 'skipped by the operator';
        run.prompt = null; run.pausedAtMs = null; say('procedure_skip');
        run.index++; run.state = 'running';
        if (run.single) { if (run.index >= run.steps.length) this.finish(run, 'completed'); else { run.state = 'paused'; run.pausedAtMs = now; } } else this.drive(run);
        return null;
      }
      case 'continue': {
        if (run.state !== 'waiting-operator' || !run.prompt) return 'nothing is waiting for the operator';
        if (run.prompt.kind === 'hazard') return 'a hazardous command needs the typed confirmation word';
        if (run.prompt.kind === 'confirm') { st.sub.confirmed = true; run.prompt = null; run.state = 'running'; this.drive(run); return null; }
        // ask-fail: carry on past the failed step
        run.prompt = null; run.state = 'running'; run.index++; say('procedure_continue'); this.drive(run); return null;
      }
      case 'confirm': {
        if (run.state !== 'waiting-operator' || run.prompt?.kind !== 'hazard') return 'no hazardous command is waiting for confirmation';
        if ((text ?? '').trim().toUpperCase() !== run.prompt.word!.toUpperCase()) return 'the typed confirmation does not match';
        st.sub.hazardOk = true; run.prompt = null; run.state = 'running'; this.drive(run); return null;
      }
      default: return `unknown action "${action}"`;
    }
  }

  // ---------- execution ----------
  tick() { for (const run of this.runs.values()) if (run.state === 'running') this.drive(run); }

  private shiftTimers(run: Run, now: number) {
    if (run.pausedAtMs === null) return;
    const d = now - run.pausedAtMs; run.pausedAtMs = null;
    const st = run.steps[run.index];
    if (st && st.sub.t0 !== null) st.sub.t0 += d;
    if (st && st.sub.deadlineMs !== null) st.sub.deadlineMs += d;
  }
  private resetStep(run: Run, st: StepState) {
    st.result = 'pending'; st.sub = newSub(); st.seen = null; st.detail = null; st.endedMs = null; st.startedMs = null;
  }

  private drive(run: Run) {
    for (let guard = 0; guard < 200 && run.state === 'running'; guard++) {
      if (run.index >= run.steps.length) { this.finish(run, 'completed'); return; }
      const def = run.proc.steps[run.index]; const st = run.steps[run.index]; const now = this.host.now();
      if (st.result === 'pending') { st.result = 'running'; st.startedMs = now; st.attempts++; this.host.event('procedure_step', run.target, { runId: run.runId, step: run.index + 1, kind: def.kind }); }
      const o = this.evalStep(run, def, st, now);
      if (o.t === 'wait') { if (o.seen !== undefined) st.seen = o.seen; return; }
      if (o.t === 'prompt') { run.state = 'waiting-operator'; run.prompt = o.prompt; return; }
      st.endedMs = this.host.now();
      if (o.seen !== undefined) st.seen = o.seen;
      if (o.t === 'pass') {
        st.result = 'passed'; st.detail = o.detail ?? null; run.index++;
        if (run.index >= run.steps.length) { this.finish(run, 'completed'); return; }
        if (run.single) { run.state = 'paused'; run.pausedAtMs = this.host.now(); return; }
        continue;
      }
      // failed
      st.result = 'failed'; st.detail = o.reason;
      this.host.event('procedure_step_failed', run.target, { runId: run.runId, step: run.index + 1, reason: o.reason });
      const policy = def.onFail ?? 'stop';
      if (policy === 'continue') { run.index++; if (run.index >= run.steps.length) { this.finish(run, 'completed'); return; } continue; }
      if (policy === 'ask') { run.state = 'waiting-operator'; run.prompt = { kind: 'ask-fail', text: `Step ${run.index + 1} failed: ${o.reason}. Continue anyway, retry the step, or abort?` }; return; }
      run.state = 'failed'; run.prompt = null; return;
    }
  }

  private evalStep(run: Run, def: Step, st: StepState, now: number): Outcome {
    const tel = () => this.host.telemetry(run.target);
    const read = (ref: string): Reading => tel().fields[ref];
    const sub = st.sub;
    switch (def.kind) {
      case 'say': return { t: 'pass', detail: def.text };
      case 'confirm': return sub.confirmed ? { t: 'pass', detail: 'confirmed by the operator' } : { t: 'prompt', prompt: { kind: 'confirm', text: def.question ?? 'Continue when ready.' } };
      case 'wait': {
        if (sub.t0 === null) { sub.t0 = now; sub.deadlineMs = now + def.seconds * 1000; }
        return now >= sub.deadlineMs! ? { t: 'pass' } : { t: 'wait' };
      }
      case 'check': { const v = read(def.when.ref); const seen = showReading(v); return evalCondition(def.when, v) ? { t: 'pass', seen } : { t: 'fail', reason: `${conditionText(def.when)} is false, saw ${seen}`, seen }; }
      case 'checkLimits': {
        const lim = tel().limits; const bad: string[] = []; const parts: string[] = [];
        for (const m of def.mnemonics) { const s = lim[m]; parts.push(`${m} ${s ?? 'no value'}`); if (s !== 'nominal') bad.push(s === undefined || s === null ? `${m} has no current value or no limits` : `${m} is ${s}`); }
        const seen = parts.join(', ');
        return bad.length ? { t: 'fail', reason: `limits not nominal: ${bad.join('; ')}`, seen } : { t: 'pass', seen };
      }
      case 'waitFor': {
        if (sub.t0 === null) { sub.t0 = now; sub.deadlineMs = now + (def.timeoutS ?? 30) * 1000; }
        const v = read(def.when.ref); const seen = showReading(v);
        if (evalCondition(def.when, v)) return { t: 'pass', seen };
        if (now >= sub.deadlineMs!) return { t: 'fail', reason: `timed out after ${def.timeoutS ?? 30} s waiting for ${conditionText(def.when)}, last value ${seen}`, seen };
        return { t: 'wait', seen };
      }
      case 'command': {
        if (sub.cmdId === null) {
          const claim = claimOf(def.command), other = claim && this.runsOn(run.target).find((r) => r !== run && isActive(r) && r.claims.has(claim));
          if (other) return { t: 'fail', reason: `${readsSecurity(other.proc) ? 'another position' : other.startedBy.position} commands the craft with another procedure: retry when that one has ended, or ask FLIGHT to abort it` };
          const hz = hazardOf(def.command);
          if (hz && !sub.hazardOk) return { t: 'prompt', prompt: { kind: 'hazard', text: hz.text, word: hz.word } };
          const built = this.buildMessage(def.command, tel());
          if (typeof built === 'string') return { t: 'fail', reason: built };
          const rec = this.host.sendCommand(run.startedBy.role, run.startedBy.position, run.target, hz ? { ...built, confirmed: true } as ClientMessage : built, { id: run.proc.id, step: run.index + 1, runId: run.runId });
          if (!rec) return { t: 'fail', reason: 'the ground did not issue the command' };
          if (claim && rec.stage !== 'refused') run.claims.add(claim);
          st.commandIds.push(rec.commandId); sub.cmdId = rec.commandId; sub.t0 = now; sub.deadlineMs = now + (def.timeoutS ?? 20) * 1000;
          if (rec.stage === 'refused') return { t: 'fail', reason: `${rec.name} refused: ${rec.reason}`, seen: 'refused' };
        }
        const r = this.host.commandRecord(run.target, sub.cmdId);
        const stage = r?.stage ?? 'sent';
        if (stage === 'completed') return { t: 'pass', seen: 'completed', detail: r?.payloadText ?? undefined };
        if (stage === 'rejected' || stage === 'refused') return { t: 'fail', reason: `${def.command.name} ${stage}${r?.reason && r.reason !== 'NONE' ? ` (${r.reason})` : ''}`, seen: stage };
        // The default wait runs from the last sign of life; a wait that the author set is the limit for the whole step.
        if (def.timeoutS === undefined && r?.progressAtMs) sub.deadlineMs = Math.max(sub.deadlineMs!, r.progressAtMs + 20_000);
        if (now >= sub.deadlineMs!) return { t: 'fail', reason: `${def.command.name} not completed within ${def.timeoutS ?? 20} s (stage ${stage})`, seen: stage };
        return { t: 'wait', seen: stage };
      }
    }
  }

  /** The console message for a step command, with telemetry-valued arguments resolved. A string is an error. */
  private buildMessage(c: StepCommand, tel: Telemetry): ClientMessage | string {
    const arg = (a: ArgValue | undefined) => (a !== null && typeof a === 'object' ? tel.fields[a.fromTelemetry] : a);
    switch (c.name) {
      case 'SET_MODE': return { type: 'command', name: 'SET_MODE', mode: c.mode, ...(c.engineeringIntervalS !== undefined ? { engineeringIntervalS: c.engineeringIntervalS } : {}) };
      case 'GET_IMAGE': {
        const v = arg(c.imageId);
        if (typeof v !== 'number' || !(v >= 1)) return `no image id: ${typeof c.imageId === 'object' ? c.imageId.fromTelemetry : String(c.imageId)} is ${showReading(v as Reading)}`;
        return { type: 'command', name: 'GET_IMAGE', imageId: v };
      }
      case 'SET_GPS': return { type: 'command', name: 'SET_GPS', gpsReceiver: c.gpsReceiver, gpsReal: c.gpsReal };
      case 'SET_POINTING': return { type: 'command', name: 'SET_POINTING', pointing: c.pointing };
      case 'SET_EQUIPMENT': return { type: 'command', name: 'SET_EQUIPMENT', item: c.item, setting: c.setting };
      default: return { type: 'command', name: c.name };
    }
  }

  // ---------- end of run and report ----------
  private finish(run: Run, outcome: 'completed' | 'aborted') {
    if (run.endedAtMs !== null) return;
    const now = this.host.now();
    run.endedAtMs = now; run.state = outcome; run.prompt = null; run.heldBy = null;
    const cur = run.steps[run.index];
    if (outcome === 'aborted' && cur && (cur.result === 'running')) { cur.result = 'failed'; cur.detail = 'aborted by the operator'; cur.endedMs = now; }
    const report = this.buildReport(run, outcome);
    try { run.reportId = writeReport(this.host.reportDir, report); } catch (e) { this.host.event('procedure_report_failed', run.target, { runId: run.runId, error: (e as Error).message }); }
    this.reports.unshift({ summary: summaryOf(report), security: readsSecurity(run.proc) });
    if (this.reports.length > 20) this.reports.pop();
    this.host.event('procedure_end', run.target, { runId: run.runId, outcome, report: run.reportId });
  }

  private buildReport(run: Run, outcome: 'completed' | 'aborted'): Report {
    const end = run.endedAtMs!;
    const steps: ReportStep[] = run.proc.steps.map((def, i) => {
      const st = run.steps[i];
      return {
        n: i + 1, kind: def.kind, label: stepLabel(def), result: st.result, attempts: st.attempts, startedAtMs: st.startedMs, endedAtMs: st.endedMs,
        durationMs: st.startedMs !== null && st.endedMs !== null ? st.endedMs - st.startedMs : null,
        condition: def.kind === 'waitFor' || def.kind === 'check' ? conditionText(def.when) : null, seen: st.seen, detail: st.detail,
        commands: st.commandIds.map((id) => { const r = this.host.commandRecord(run.target, id); return { commandId: id, text: r?.text ?? '', finalStage: r?.stage ?? 'unknown' }; }),
      };
    });
    return {
      runId: run.runId, procedureId: run.proc.id, title: run.proc.title, purpose: run.proc.purpose, target: run.target, outcome,
      startedBy: run.startedBy, startedAtMs: run.startedAtMs, endedAtMs: end, durationMs: end - run.startedAtMs,
      startedIso: new Date(run.startedAtMs).toISOString(), endedIso: new Date(end).toISOString(), singleStep: run.single, steps,
    };
  }

  // ---------- view ----------
  /** Without an actor: the run that the wall display would show if it saw the link security. */
  runView(target: string, actor?: Actor): RunView | null {
    const run = actor ? this.runFor(target, actor) : this.leading(this.runsOn(target));
    if (!run || (actor && !maySee(run, actor))) return null;
    const now = run.pausedAtMs ?? this.host.now();
    const steps: StepView[] = run.proc.steps.map((def, i) => {
      const st = run.steps[i];
      const cd = st.result === 'running' && st.sub.deadlineMs !== null ? Math.max(0, Math.ceil((st.sub.deadlineMs - now) / 1000)) : null;
      return {
        n: i + 1, kind: def.kind, label: stepLabel(def), result: st.result,
        condition: def.kind === 'waitFor' || def.kind === 'check' ? conditionText(def.when) : null,
        seen: st.seen, countdownS: cd, detail: st.detail, commandIds: st.commandIds.slice(),
        durationMs: st.startedMs !== null && st.endedMs !== null ? st.endedMs - st.startedMs : null, attempts: st.attempts,
      };
    });
    return {
      runId: run.runId, procedureId: run.proc.id, title: run.proc.title, purpose: run.proc.purpose, target: run.target, state: run.state, startedBy: run.startedBy,
      startedAtMs: run.startedAtMs, endedAtMs: run.endedAtMs, current: run.index, singleStep: run.single, heldBy: run.heldBy, prompt: run.prompt, steps, reportId: run.reportId,
    };
  }
  view(target: string, actor: Actor): ProcedureView {
    const security = seesSecurity(actor.role, actor.position);
    const own = this.runFor(target, actor);
    const others = this.runsOn(target).filter((r) => r !== own && isActive(r) && maySee(r, actor)).map((r): OtherRun => ({
      runId: r.runId, title: r.proc.title, position: r.startedBy.position, state: r.state, step: r.index + 1, steps: r.steps.length, label: stepLabel(r.proc.steps[r.index]), heldBy: r.heldBy,
    }));
    return { run: this.runView(target, actor), others, reports: this.reports.filter((r) => security || !r.security).slice(0, 10).map((r) => r.summary) };
  }
}
