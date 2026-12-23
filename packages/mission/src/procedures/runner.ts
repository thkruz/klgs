/**
 * Procedure runner: executes a written procedure step by step against one target. One active run per target. A run acts with the role and
 * position of the console that started it, and its commands go through Ground.command, so position authority and the hazardous
 * confirmation apply exactly as for a console command. Time comes from the host, so tests can drive it with a fake clock and tick().
 */
import type { ClientMessage, CommandRecord, ConsolePosition, LimitState, Role } from '../api';
import { onlyObserves } from '../positions';
import { seesSecurity } from '../security';
import { SECURITY_FIELDS, conditionText, evalCondition, hazardOf, showReading, stepLabel, validateProcedures } from './define';
import type { Reading, ValidateContext } from './define';
import { listReportSummaries, summaryOf, writeReport } from './report';
import type { ArgValue, Procedure, ProcedureCatalogEntry, ProcedureView, Prompt, Report, ReportStep, ReportSummary, RunAction, RunState, RunView, Step, StepCommand, StepResult, StepView } from './types';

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
  runId: string; proc: Procedure; target: string; startedBy: { role: Role; position: ConsolePosition }; startedAtMs: number; endedAtMs: number | null;
  state: RunState; index: number; steps: StepState[]; single: boolean; prompt: Prompt | null; pausedAtMs: number | null; reportId: string | null;
}
type Outcome = { t: 'pass'; detail?: string; seen?: string } | { t: 'fail'; reason: string; seen?: string } | { t: 'wait'; seen?: string } | { t: 'prompt'; prompt: Prompt };

const newSub = (): Sub => ({ t0: null, cmdId: null, hazardOk: false, confirmed: false, deadlineMs: null });
const ACTIVE: RunState[] = ['running', 'paused', 'waiting-operator', 'failed'];
const isActive = (r: Run) => ACTIVE.includes(r.state);

export class ProcedureRunner {
  private procs = new Map<string, Procedure>();
  private runs = new Map<string, Run>();
  private reports: ReportSummary[] = [];
  private counter = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  /** Throws with every problem found when the catalogue is invalid. */
  constructor(private host: ProcHost, catalog: Procedure[], ctx: ValidateContext) {
    const errors = validateProcedures(catalog, ctx);
    if (errors.length) throw new Error(`invalid procedures:\n  ${errors.join('\n  ')}`);
    for (const p of catalog) this.procs.set(p.id, p);
    // reports written before this process started (same session folder) stay listed
    this.reports = listReportSummaries(host.reportDir).slice(0, 20);
  }

  /** Ticks every 200 ms. Not used by tests, which call tick() themselves. */
  startTimer() { if (!this.timer) { this.timer = setInterval(() => this.tick(), 200); this.timer.unref?.(); } }
  stopTimer() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  // ---------- catalogue ----------
  catalog(): ProcedureCatalogEntry[] {
    return [...this.procs.values()].map((p) => ({ id: p.id, title: p.title, purpose: p.purpose, position: p.position,
      steps: p.steps.map((s, i) => ({ n: i + 1, kind: s.kind, label: stepLabel(s), condition: s.kind === 'waitFor' || s.kind === 'check' ? conditionText(s.when) : null })) }));
  }

  /** A run is active on the target and keeps the contact open. A run of a position without commands does not. */
  holdsContact(target: string): boolean {
    const r = this.runs.get(target);
    return !!r && isActive(r) && !onlyObserves(r.startedBy.role, r.startedBy.position);
  }

  // ---------- control ----------
  private canControl(run: Run, actor: { role: Role; position: ConsolePosition }): string | null {
    if (actor.position === 'WALL') return 'the wall display is read-only';
    if (actor.role === 'instructor' || actor.position === 'FLIGHT') return null;
    if (actor.role === run.startedBy.role && actor.position === run.startedBy.position) return null;
    return `only the console that started the run (${run.startedBy.position}), FLIGHT or the instructor may control it`;
  }

  /** Returns an error text, or null on success. */
  start(target: string, procedureId: string, actor: { role: Role; position: ConsolePosition }, opts: { singleStep?: boolean } = {}): string | null {
    if (actor.position === 'WALL') return 'the wall display is read-only';
    const proc = this.procs.get(procedureId);
    // A position without commands may run its own procedures that send nothing, and no others.
    const own = proc?.position === actor.position && proc.steps.every((s) => s.kind !== 'command');
    if (onlyObserves(actor.role, actor.position) && !own) return `the ${actor.position} position may not start ${proc ? 'this' : 'a'} procedure`;
    if (!proc) return `unknown procedure "${procedureId}"`;
    if (!seesSecurity(actor.role, actor.position) && proc.steps.some((s) => (s.kind === 'check' || s.kind === 'waitFor') && SECURITY_FIELDS.includes(s.when.ref))) return `the ${actor.position} position does not see the link security that this procedure reads`;
    const cur = this.runs.get(target);
    if (cur && isActive(cur)) return `a procedure is already running on ${target}: ${cur.proc.title}`;
    const now = this.host.now();
    const d = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
    const runId = `${proc.id}-${d.slice(0, 8)}-${d.slice(9, 15)}-${++this.counter}`;
    const run: Run = {
      runId, proc, target, startedBy: { role: actor.role, position: actor.position }, startedAtMs: now, endedAtMs: null,
      state: opts.singleStep ? 'paused' : 'running', index: 0, single: !!opts.singleStep, prompt: null, pausedAtMs: opts.singleStep ? now : null, reportId: null,
      steps: proc.steps.map(() => ({ result: 'pending' as StepResult, startedMs: null, endedMs: null, attempts: 0, seen: null, detail: null, commandIds: [], sub: newSub() })),
    };
    this.runs.set(target, run);
    this.host.event('procedure_start', target, { runId, procedure: proc.id, role: actor.role, position: actor.position, singleStep: run.single });
    this.drive(run);
    return null;
  }

  /** Control action from a console. text carries the typed word of a hazardous command. */
  control(target: string, action: RunAction, actor: { role: Role; position: ConsolePosition }, text?: string): string | null {
    const run = this.runs.get(target);
    if (!run) return 'no procedure run on this target';
    const denied = this.canControl(run, actor);
    if (denied) return denied;
    const now = this.host.now();
    if (action === 'dismiss') { if (isActive(run)) return 'the run is still active'; this.runs.delete(target); return null; }
    if (!isActive(run)) return `the run has ended (${run.state})`;
    const st = run.steps[run.index];
    const say = (kind: string) => this.host.event(kind, target, { runId: run.runId, step: run.index + 1, role: actor.role, position: actor.position });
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
          const hz = hazardOf(def.command);
          if (hz && !sub.hazardOk) return { t: 'prompt', prompt: { kind: 'hazard', text: hz.text, word: hz.word } };
          const built = this.buildMessage(def.command, tel());
          if (typeof built === 'string') return { t: 'fail', reason: built };
          const rec = this.host.sendCommand(run.startedBy.role, run.startedBy.position, run.target, hz ? { ...built, confirmed: true } as ClientMessage : built, { id: run.proc.id, step: run.index + 1, runId: run.runId });
          if (!rec) return { t: 'fail', reason: 'the ground did not issue the command' };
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
    run.endedAtMs = now; run.state = outcome; run.prompt = null;
    const cur = run.steps[run.index];
    if (outcome === 'aborted' && cur && (cur.result === 'running')) { cur.result = 'failed'; cur.detail = 'aborted by the operator'; cur.endedMs = now; }
    const report = this.buildReport(run, outcome);
    try { run.reportId = writeReport(this.host.reportDir, report); } catch (e) { this.host.event('procedure_report_failed', run.target, { runId: run.runId, error: (e as Error).message }); }
    this.reports.unshift(summaryOf(report));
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
  runView(target: string): RunView | null {
    const run = this.runs.get(target); if (!run) return null;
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
      startedAtMs: run.startedAtMs, endedAtMs: run.endedAtMs, current: run.index, singleStep: run.single, prompt: run.prompt, steps, reportId: run.reportId,
    };
  }
  view(target: string): ProcedureView { return { run: this.runView(target), reports: this.reports.slice(0, 10) }; }
}
