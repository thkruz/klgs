import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineProcedure, evalCondition, step } from '@klgs/mission/procedures/define';
import { validateProcedures } from '@klgs/mission-klsat/procedures';
import { ProcedureRunner } from '@klgs/mission/procedures/runner';
import type { ProcHost, Telemetry } from '@klgs/mission/procedures/runner';
import type { Procedure } from '@klgs/mission/procedures/types';
import type { ClientMessage, CommandRecord, ConsolePosition } from '@klgs/mission/api';
import { authorityRefusal, authKey } from '../src/positions';
import { PROCEDURES } from '@klgs/mission-klsat/profiles/spacecraft/klsat-1/procedures/index';

const MN = new Set(['BATT_SOC', 'BATT_V', 'BATT_T', 'EPS_LOAD', 'REC_DEPTH']);
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A fake host: a clock, settable telemetry and commands that go through the real authority and hazard rules. */
function rig(procs: Procedure[]) {
  const dir = mkdtempSync(join(tmpdir(), 'klsat-proc-')); dirs.push(dir);
  const h = {
    t: 1_000_000, tel: { fields: { connected: true, stale: false, mode: 'NOMINAL', canCommand: true, captureState: 'IDLE', BATT_SOC: 80, lastImageId: 3 }, limits: { BATT_SOC: 'nominal', BATT_V: 'nominal' } } as Telemetry,
    sent: [] as { msg: ClientMessage; role: string; position: string; proc: any }[], stages: new Map<number, { stage: string; reason: string | null; progressAtMs?: number }>(), nextId: 100, events: [] as string[],
  };
  const host: ProcHost = {
    now: () => h.t,
    sendCommand: (role, position, _target, msg, proc) => {
      h.sent.push({ msg, role, position, proc });
      const key = authKey(msg);
      let refuse: string | null = key ? authorityRefusal(role, position, key) : null;
      const m = msg as any;
      const hazardous = m.name === 'SET_MODE' && (m.mode === 0 || m.mode === 2);
      if (!refuse && hazardous && m.confirmed !== true) refuse = 'hazardous command needs the typed confirmation';
      const rec = { commandId: h.nextId++, name: m.name, stage: refuse ? 'refused' : 'sent', reason: refuse, args: {} } as unknown as CommandRecord;
      h.stages.set(rec.commandId, { stage: rec.stage, reason: refuse });
      return rec;
    },
    commandRecord: (_t, id) => { const s = h.stages.get(id); return s ? { stage: s.stage, reason: s.reason, text: `cmd ${id}`, payloadText: null, progressAtMs: s.progressAtMs ?? null } : null; },
    telemetry: () => h.tel,
    event: (k) => { h.events.push(k); },
    reportDir: join(dir, 'procedures'),
  };
  const runner = new ProcedureRunner(host, procs, { mnemonics: MN });
  const advance = (ms: number) => { h.t += ms; runner.tick(); };
  const fin = (id: number, stage = 'completed') => { h.stages.set(id, { stage, reason: stage === 'rejected' ? 'WRONG_MODE' : null }); runner.tick(); };
  return { h, runner, advance, fin, dir };
}
const FLIGHT = { role: 'operator', position: 'FLIGHT' } as const;
const proc = (steps: Procedure['steps'], over: Partial<Procedure> = {}) => defineProcedure({ id: 'p', title: 'P', purpose: 'test', position: 'FLIGHT', steps, ...over });
const view = (r: ReturnType<typeof rig>, actor?: { role: 'operator' | 'instructor'; position: ConsolePosition }) => r.runner.runView('sim', actor)!;

describe('procedure validation', () => {
  const ctx = { mnemonics: MN };
  it('accepts the shipped KLSAT-1 procedures with the real mnemonics', () => {
    expect(PROCEDURES.map((p) => p.id)).toEqual(['pass-start-checkout', 'take-and-retrieve-picture', 'power-save', 'safe-recovery',
      'contact-close-out', 'battery-check', 'command-link-check', 'picture-readiness', 'rest-of-picture', 'link-security-check', 'after-contact-review']);
    expect(validateProcedures(PROCEDURES, ctx)).toEqual([]);
  });
  it('names the procedure and step of every problem', () => {
    const bad = [proc([step.check('NOPE', '==', 1), step.checkLimits(['BATT_X']), step.waitFor('mode', '==', 'WARM'), step.command({ name: 'SET_MODE', mode: 5 as 1 }),
      step.check('mode', '<', 3), step.wait(0), step.waitFor('BATT_SOC', 'between', [9, 1])], { id: 'bad-one' })];
    const e = validateProcedures(bad, ctx);
    expect(e.length).toBe(7);
    expect(e[0]).toMatch(/procedure bad-one step 1: unknown telemetry reference "NOPE"/);
    expect(e[1]).toMatch(/step 2: unknown Systems mnemonic "BATT_X"/);
    expect(e[2]).toMatch(/step 3: mode is never "WARM"/);
    expect(e[3]).toMatch(/step 4: SET_MODE needs mode 0, 1 or 2/);
    expect(e[4]).toMatch(/step 5: operator < needs a numeric/);
  });
  it('rejects duplicate ids, empty procedures, bad onFail and an unknown position', () => {
    const e = validateProcedures([proc([step.say('x')]), proc([step.say('x', { onFail: 'explode' as 'stop' })]), proc([], { id: 'e' }), proc([step.say('x')], { id: 'q', position: 'NOPE' as 'FLIGHT' })], ctx);
    expect(e.join('\n')).toMatch(/duplicate id/); expect(e.join('\n')).toMatch(/onFail must be/); expect(e.join('\n')).toMatch(/no steps/); expect(e.join('\n')).toMatch(/unknown position "NOPE"/);
  });
  it('the runner constructor throws the whole list at server start', () => {
    expect(() => rig([proc([step.check('NOPE', '==', 1)])])).toThrow(/invalid procedures:\n {2}procedure p step 1: unknown telemetry reference/);
  });
  it('evaluates every operator and treats a missing value as false', () => {
    const c = (op: any, value: any) => ({ ref: 'x', op, value });
    expect(evalCondition(c('==', 'A'), 'A')).toBe(true); expect(evalCondition(c('!=', 'A'), 'B')).toBe(true); expect(evalCondition(c('!=', 'A'), null)).toBe(false);
    expect(evalCondition(c('<', 5), 4)).toBe(true); expect(evalCondition(c('>', 5), 5)).toBe(false); expect(evalCondition(c('<=', 5), 5)).toBe(true); expect(evalCondition(c('>=', 5), 4)).toBe(false);
    expect(evalCondition(c('between', [1, 3]), 3)).toBe(true); expect(evalCondition(c('between', [1, 3]), 3.1)).toBe(false); expect(evalCondition(c('==', 1), undefined)).toBe(false);
  });
});

describe('step kinds', () => {
  it('say, check and checkLimits pass straight through and record the value seen', () => {
    const r = rig([proc([step.say('hello'), step.check('BATT_SOC', '>', 50), step.checkLimits(['BATT_SOC', 'BATT_V'])])]);
    expect(r.runner.start('sim', 'p', FLIGHT)).toBeNull();
    const v = view(r);
    expect(v.state).toBe('completed'); expect(v.steps.map((s) => s.result)).toEqual(['passed', 'passed', 'passed']);
    expect(v.steps[1].seen).toBe('80'); expect(v.steps[2].seen).toBe('BATT_SOC nominal, BATT_V nominal');
  });
  it('a failed check stops the run with the value seen, and retry passes once the value is good', () => {
    const r = rig([proc([step.check('BATT_SOC', '>', 90), step.say('after')])]);
    r.runner.start('sim', 'p', FLIGHT);
    let v = view(r);
    expect(v.state).toBe('failed'); expect(v.steps[0]).toMatchObject({ result: 'failed', seen: '80' }); expect(v.steps[0].detail).toMatch(/BATT_SOC > 90 is false, saw 80/);
    r.h.tel.fields.BATT_SOC = 95;
    expect(r.runner.control('sim', 'retry', FLIGHT)).toBeNull();
    v = view(r);
    expect(v.state).toBe('completed'); expect(v.steps[0]).toMatchObject({ result: 'passed', attempts: 2 });
  });
  it('checkLimits fails on a caution row and on a row with no value', () => {
    const r = rig([proc([step.checkLimits(['BATT_SOC', 'BATT_V', 'BATT_T'])])]);
    r.h.tel.limits.BATT_V = 'caution';
    r.runner.start('sim', 'p', FLIGHT);
    expect(view(r).steps[0].detail).toMatch(/BATT_V is caution; BATT_T has no current value/);
  });
  it('waitFor passes when the value arrives, shows a countdown, and fails on timeout', () => {
    const r = rig([proc([step.waitFor('mode', '==', 'POWER_SAVE', 10)])]);
    r.runner.start('sim', 'p', FLIGHT);
    expect(view(r).steps[0]).toMatchObject({ result: 'running', seen: 'NOMINAL', countdownS: 10 });
    r.advance(4000);
    expect(view(r).steps[0].countdownS).toBe(6);
    r.h.tel.fields.mode = 'POWER_SAVE'; r.advance(500);
    expect(view(r).state).toBe('completed');
    const t = rig([proc([step.waitFor('mode', '==', 'POWER_SAVE', 10)])]);
    t.runner.start('sim', 'p', FLIGHT); t.advance(9000); expect(view(t).state).toBe('running'); t.advance(1500);
    expect(view(t).state).toBe('failed'); expect(view(t).steps[0].detail).toMatch(/timed out after 10 s waiting for mode == POWER_SAVE, last value NOMINAL/);
  });
  it('wait counts seconds and confirm holds until Continue', () => {
    const r = rig([proc([step.wait(5), step.confirm('Ready?'), step.say('go')])]);
    r.runner.start('sim', 'p', FLIGHT);
    expect(view(r).state).toBe('running'); r.advance(4900); expect(view(r).state).toBe('running'); r.advance(200);
    expect(view(r)).toMatchObject({ state: 'waiting-operator', prompt: { kind: 'confirm', text: 'Ready?' } });
    r.advance(60_000); expect(view(r).state).toBe('waiting-operator');
    expect(r.runner.control('sim', 'continue', FLIGHT)).toBeNull();
    expect(view(r).state).toBe('completed');
  });
  it('a command step sends once, waits for COMPLETED, and fails on REJECTED or a missing answer', () => {
    const r = rig([proc([step.command({ name: 'PING' }), step.say('x')])]);
    r.runner.start('sim', 'p', FLIGHT);
    expect(r.h.sent).toHaveLength(1); expect(r.h.sent[0].proc).toMatchObject({ id: 'p', step: 1 });
    expect(view(r).steps[0]).toMatchObject({ result: 'running', commandIds: [100], seen: 'sent' });
    r.advance(1000); expect(r.h.sent).toHaveLength(1);
    r.fin(100);
    expect(view(r).state).toBe('completed');
    const rj = rig([proc([step.command({ name: 'CAPTURE' })])]); rj.runner.start('sim', 'p', FLIGHT); rj.fin(100, 'rejected');
    expect(view(rj)).toMatchObject({ state: 'failed' }); expect(view(rj).steps[0].detail).toMatch(/CAPTURE rejected \(WRONG_MODE\)/);
    const to = rig([proc([step.command({ name: 'CAPTURE' }, { timeoutS: 5 })])]); to.runner.start('sim', 'p', FLIGHT); to.advance(5200);
    expect(view(to).steps[0].detail).toMatch(/not completed within 5 s \(stage sent\)/);
  });
  it('waits longer while a picture arrives, unless the step sets its own limit', () => {
    const start = (timeoutS?: number) => {
      const r = rig([proc([step.command({ name: 'GET_IMAGE', imageId: 3 }, timeoutS === undefined ? {} : { timeoutS })])]); r.runner.start('sim', 'p', FLIGHT);
      const piece = () => r.h.stages.set(100, { stage: 'accepted', reason: null, progressAtMs: r.h.t });
      r.advance(15_000); piece(); r.advance(15_000); return { r, piece };
    };
    const { r, piece } = start(); expect(view(r).state).toBe('running');
    piece(); r.advance(19_000); expect(view(r).state).toBe('running'); r.advance(1500);
    expect(view(r).steps[0].detail).toMatch(/not completed within 20 s \(stage accepted\)/);
    expect(view(start(20).r).state).toBe('failed');
  });
  it('a command argument can come from telemetry, and a missing value fails the step', () => {
    const r = rig([proc([step.command({ name: 'GET_IMAGE', imageId: { fromTelemetry: 'lastImageId' } })])]);
    r.runner.start('sim', 'p', FLIGHT);
    expect(r.h.sent[0].msg).toMatchObject({ name: 'GET_IMAGE', imageId: 3 });
    const n = rig([proc([step.command({ name: 'GET_IMAGE', imageId: { fromTelemetry: 'lastImageId' } })])]);
    n.h.tel.fields.lastImageId = null; n.runner.start('sim', 'p', FLIGHT);
    expect(view(n).state).toBe('failed'); expect(view(n).steps[0].detail).toMatch(/no image id: lastImageId is no value/);
  });
});

describe('failure policy and control', () => {
  const failing = (onFail?: 'stop' | 'ask' | 'continue') => rig([proc([step.check('BATT_SOC', '>', 99, { onFail }), step.say('next')])]);
  it('stop: failed state, then skip moves on', () => {
    const r = failing(); r.runner.start('sim', 'p', FLIGHT);
    expect(view(r).state).toBe('failed'); expect(view(r).current).toBe(0);
    r.runner.control('sim', 'skip', FLIGHT);
    expect(view(r).state).toBe('completed'); expect(view(r).steps.map((s) => s.result)).toEqual(['skipped', 'passed']);
  });
  it('ask: waits for the operator, who may continue, retry or abort', () => {
    const r = failing('ask'); r.runner.start('sim', 'p', FLIGHT);
    expect(view(r)).toMatchObject({ state: 'waiting-operator', prompt: { kind: 'ask-fail' } });
    r.runner.control('sim', 'continue', FLIGHT);
    expect(view(r).state).toBe('completed'); expect(view(r).steps.map((s) => s.result)).toEqual(['failed', 'passed']);
    const a = failing('ask'); a.runner.start('sim', 'p', FLIGHT); a.runner.control('sim', 'abort', FLIGHT); expect(view(a).state).toBe('aborted');
  });
  it('continue: logs the failure and goes on by itself', () => {
    const r = failing('continue'); r.runner.start('sim', 'p', FLIGHT);
    expect(view(r).state).toBe('completed'); expect(view(r).steps.map((s) => s.result)).toEqual(['failed', 'passed']);
  });
  it('pause holds a running wait and resume extends its deadline by the pause', () => {
    const r = rig([proc([step.wait(10)])]); r.runner.start('sim', 'p', FLIGHT);
    r.advance(4000); r.runner.control('sim', 'pause', FLIGHT); expect(view(r).state).toBe('paused'); expect(view(r).steps[0].countdownS).toBe(6);
    r.advance(60_000); expect(view(r).state).toBe('paused');
    r.runner.control('sim', 'resume', FLIGHT); r.advance(5900); expect(view(r).state).toBe('running'); r.advance(200); expect(view(r).state).toBe('completed');
  });
  it('single-step mode runs one step per press', () => {
    const r = rig([proc([step.say('a'), step.say('b'), step.say('c')])]);
    r.runner.start('sim', 'p', FLIGHT, { singleStep: true });
    expect(view(r)).toMatchObject({ state: 'paused', current: 0, singleStep: true });
    r.runner.control('sim', 'step', FLIGHT); expect(view(r)).toMatchObject({ state: 'paused', current: 1 });
    r.runner.control('sim', 'step', FLIGHT); expect(view(r)).toMatchObject({ state: 'paused', current: 2 });
    r.runner.control('sim', 'step', FLIGHT); expect(view(r).state).toBe('completed');
  });
  it('only one active run per position and target; a finished run can be replaced', () => {
    const r = rig([proc([step.confirm()])]); r.runner.start('sim', 'p', FLIGHT);
    expect(r.runner.start('sim', 'p', FLIGHT)).toBe('the FLIGHT position already has a procedure running on sim: P');
    expect(r.runner.start('sim', 'p', { role: 'instructor', position: 'FLIGHT' })).toMatch(/FLIGHT position already has/);
    r.runner.control('sim', 'abort', FLIGHT);
    expect(r.runner.start('sim', 'p', FLIGHT)).toBeNull();
    expect(r.runner.start('phone', 'p', FLIGHT)).toBeNull();
    expect(r.runner.start('phone', 'nope', FLIGHT)).toMatch(/unknown procedure/);
  });
  it('the wall may not start or control', () => {
    const r = rig([proc([step.confirm()])]), wall = { role: 'operator', position: 'WALL' } as const;
    r.runner.start('sim', 'p', FLIGHT);
    expect(r.runner.start('sim', 'p', wall)).toMatch(/read-only/);
    expect(r.runner.control('sim', 'abort', wall)).toMatch(/read-only/);
    expect(r.runner.control('sim', 'abort', wall, undefined, view(r).runId)).toMatch(/read-only/);
  });
});

describe('authority and hazardous commands', () => {
  it('a command outside the starting position is refused by the same rule as the console, and the step fails', () => {
    const r = rig([proc([step.command({ name: 'CAPTURE' })])]);
    r.runner.start('sim', 'p', { role: 'operator', position: 'EPS' });
    expect(r.h.sent[0]).toMatchObject({ role: 'operator', position: 'EPS' });
    expect(view(r).state).toBe('failed'); expect(view(r).steps[0].detail).toMatch(/CAPTURE refused: CAPTURE is outside the EPS position's authority/);
    const ok = rig([proc([step.command({ name: 'CAPTURE' })])]);
    ok.runner.start('sim', 'p', { role: 'instructor', position: 'EPS' }); expect(view(ok).state).toBe('running');
  });
  it('a hazardous command waits for the typed word before it is sent with confirmed', () => {
    const eps = { role: 'operator', position: 'EPS' } as const;
    const r = rig([proc([step.command({ name: 'SET_MODE', mode: 2, engineeringIntervalS: 10 })])]);
    r.runner.start('sim', 'p', eps);
    expect(r.h.sent).toHaveLength(0); expect(view(r)).toMatchObject({ state: 'waiting-operator', prompt: { kind: 'hazard', word: 'SLEEP' } });
    expect(r.runner.control('sim', 'continue', eps)).toMatch(/typed confirmation word/);
    expect(r.runner.control('sim', 'confirm', eps, 'SAFE')).toMatch(/does not match/);
    expect(r.h.sent).toHaveLength(0);
    expect(r.runner.control('sim', 'confirm', eps, ' sleep ')).toBeNull();
    expect(r.h.sent).toHaveLength(1);
    expect(r.h.sent[0].msg).toMatchObject({ name: 'SET_MODE', mode: 2, engineeringIntervalS: 10, confirmed: true });
    expect(r.h.sent[0].position).toBe('EPS');
  });
  it('SAFE needs FLIGHT even with the typed word', () => {
    const r = rig([proc([step.command({ name: 'SET_MODE', mode: 0 })])]);
    r.runner.start('sim', 'p', { role: 'operator', position: 'EPS' }); r.runner.control('sim', 'confirm', { role: 'operator', position: 'EPS' }, 'SAFE');
    expect(view(r).state).toBe('failed'); expect(view(r).steps[0].detail).toMatch(/only the FLIGHT position may command SAFE/);
  });
});

describe('report', () => {
  it('writes JSON and Markdown with who, times, per-step results, the value seen and command ids with their final stage', () => {
    const r = rig([proc([step.check('BATT_SOC', '>', 50), step.command({ name: 'PING' }), step.check('mode', '==', 'SAFE', { onFail: 'continue' }), step.say('end')], { title: 'Demo run' })]);
    r.runner.start('sim', 'p', { role: 'operator', position: 'FLIGHT' });
    r.advance(2500); r.fin(100);
    const v = view(r); expect(v.state).toBe('completed'); expect(v.reportId).toBe(v.runId);
    const j = JSON.parse(readFileSync(join(r.dir, 'procedures', `${v.runId}.json`), 'utf8'));
    expect(j).toMatchObject({ procedureId: 'p', title: 'Demo run', outcome: 'completed', target: 'sim', startedBy: { role: 'operator', position: 'FLIGHT' } });
    expect(j.startedIso).toMatch(/^\d{4}-\d\d-\d\dT/); expect(j.durationMs).toBe(2500);
    expect(j.steps.map((s: any) => s.result)).toEqual(['passed', 'passed', 'failed', 'passed']);
    expect(j.steps[0]).toMatchObject({ seen: '80', condition: 'BATT_SOC > 50' });
    expect(j.steps[1].commands).toEqual([{ commandId: 100, text: 'cmd 100', finalStage: 'completed' }]);
    expect(j.steps[2]).toMatchObject({ seen: 'NOMINAL' });
    const md = readFileSync(join(r.dir, 'procedures', `${v.runId}.md`), 'utf8');
    expect(md).toMatch(/# Procedure report: Demo run/); expect(md).toMatch(/Run by: operator at the FLIGHT position/); expect(md).toMatch(/Outcome: COMPLETED/);
    expect(md).toMatch(/\| 2 \| Send PING \| passed .*#100 cmd 100 \(completed\)/); expect(md).toMatch(/1 failed/);
    expect(r.runner.view('sim', FLIGHT).reports[0]).toMatchObject({ runId: v.runId, outcome: 'completed', passed: 3, failed: 1 });
  });
  it('an aborted run reports the steps it never reached', () => {
    const r = rig([proc([step.say('a'), step.confirm(), step.say('c')])]);
    r.runner.start('sim', 'p', FLIGHT); r.runner.control('sim', 'abort', FLIGHT);
    const v = view(r); expect(v.state).toBe('aborted');
    const j = JSON.parse(readFileSync(join(r.dir, 'procedures', `${v.runId}.json`), 'utf8'));
    expect(j.outcome).toBe('aborted'); expect(j.steps.map((s: any) => s.result)).toEqual(['passed', 'failed', 'pending']);
    expect(readFileSync(join(r.dir, 'procedures', `${v.runId}.md`), 'utf8')).toMatch(/not reached/);
    expect(existsSync(join(r.dir, 'procedures', `${v.runId}.md`))).toBe(true);
  });
  it('lists the reports that are already in the session folder when a new runner starts (server restart)', () => {
    const r = rig([proc([step.say('a')])]);
    r.runner.start('sim', 'p', FLIGHT); r.advance(1000);
    const id = view(r).runId;
    expect(existsSync(join(r.dir, 'procedures', `${id}.json`))).toBe(true);
    const again = new ProcedureRunner({ ...(r.runner as any).host, now: () => r.h.t }, [proc([step.say('a')])], { mnemonics: MN });
    expect(again.view('sim', FLIGHT).reports.map((x) => x.runId)).toEqual([id]);
    expect(again.view('sim', FLIGHT).reports[0]).toMatchObject({ outcome: 'completed', total: 1 });
  });
});

/** Telemetry of a healthy contact with every field and row that the position procedures read. */
const healthy = (): Telemetry => ({
  fields: {
    connected: true, stale: false, canCommand: true, mode: 'NOMINAL', contact: 'YES', sun: 'SUNLIT', captureState: 'IDLE', heater: 'AUTO', cameraCover: 'OPEN', attitudeControl: 'NADIR_POINTING',
    signalLocked: true, commandLinkReady: true, commandHold: false, scheduleKnown: true, transferRunning: false, queuedCommands: 0, incompletePictures: 0, incompleteImageId: null,
    securityProblem: false, securityAlarm: false, securityBadMac: false, securityBadSequence: false, securityAssociationOk: true, unknownSenders: 0,
    BATT_SOC: 80, BATT_V: 4, BATT_T: 20, EPS_LOAD: 2, REC_DEPTH: 10,
  },
  limits: { BATT_SOC: 'nominal', BATT_V: 'nominal', BATT_T: 'nominal', EPS_LOAD: 'nominal', REC_DEPTH: 'nominal' },
});

describe('position procedures', () => {
  interface Case {
    id: string; position: ConsolePosition; before?: (t: Telemetry) => void;
    /** What the craft and the ground do when a command completes. */
    effect?: (name: string, t: Telemetry) => void;
    bad: (t: Telemetry) => void; stopsAt: number; state: 'failed' | 'waiting-operator';
  }
  const CASES: Case[] = [
    { id: 'contact-close-out', position: 'FLIGHT', bad: (t) => { t.fields.transferRunning = true; }, stopsAt: 5, state: 'waiting-operator' },
    { id: 'battery-check', position: 'EPS', effect: (_n, t) => { t.fields.heater = 'OFF'; }, bad: (t) => { t.fields.BATT_T = 2; }, stopsAt: 4, state: 'failed' },
    { id: 'command-link-check', position: 'COMMS', bad: (t) => { t.fields.commandLinkReady = false; }, stopsAt: 6, state: 'waiting-operator' },
    { id: 'picture-readiness', position: 'PAYLOAD', bad: (t) => { t.fields.cameraCover = 'CLOSED'; }, stopsAt: 5, state: 'waiting-operator' },
    {
      id: 'rest-of-picture', position: 'PAYLOAD', before: (t) => { t.fields.incompletePictures = 1; t.fields.incompleteImageId = 7; },
      effect: (_n, t) => { t.fields.incompletePictures = 0; t.fields.incompleteImageId = null; },
      bad: (t) => { t.fields.incompletePictures = 0; }, stopsAt: 5, state: 'failed',
    },
    { id: 'link-security-check', position: 'CYBER', bad: (t) => { t.fields.securityAlarm = true; }, stopsAt: 7, state: 'waiting-operator' },
    { id: 'after-contact-review', position: 'ANALYSIS', before: (t) => { t.fields.contact = 'NO'; t.fields.stale = true; }, bad: (t) => { t.fields.incompletePictures = 2; }, stopsAt: 4, state: 'waiting-operator' },
  ];
  const setup = (c: Case) => {
    const r = rig(PROCEDURES);
    r.h.tel = healthy();
    c.before?.(r.h.tel);
    return r;
  };
  /** Press Continue on every confirm and complete every command, until the run ends or stops. */
  const fly = (r: ReturnType<typeof rig>, c: Case, actor: { role: 'operator'; position: ConsolePosition }) => {
    for (let guard = 0; guard < 100; guard++) {
      const v = view(r, actor);
      if (v.state === 'waiting-operator' && v.prompt?.kind === 'confirm') { expect(r.runner.control('sim', 'continue', actor)).toBeNull(); continue; }
      if (v.state !== 'running') return;
      const step = v.steps[v.current];
      if (step.kind === 'command') { c.effect?.(step.label, r.h.tel); r.fin(step.commandIds[0]); continue; }
      r.advance(1000);
    }
  };
  for (const c of CASES) {
    const actor = { role: 'operator', position: c.position } as const;
    it(`${c.id}: ${c.position} starts it and the happy path completes`, () => {
      const p = PROCEDURES.find((x) => x.id === c.id)!;
      expect(p.position).toBe(c.position);
      expect(p.steps.length).toBeGreaterThanOrEqual(6); expect(p.steps.length).toBeLessThanOrEqual(12);
      const r = setup(c);
      expect(r.runner.start('sim', c.id, actor)).toBeNull();
      fly(r, c, actor);
      expect(view(r, actor).steps.filter((s) => s.result !== 'passed')).toEqual([]);
      expect(view(r, actor).state).toBe('completed');
      // every command went out inside the position's rights
      for (const s of r.h.sent) expect(authorityRefusal('operator', c.position, authKey(s.msg)!)).toBeNull();
    });
    it(`${c.id}: stops at step ${c.stopsAt} when the value is bad`, () => {
      const r = setup(c);
      c.bad(r.h.tel);
      expect(r.runner.start('sim', c.id, actor)).toBeNull();
      fly(r, c, actor);
      expect(view(r, actor).state).toBe(c.state);
      expect(view(r, actor).current).toBe(c.stopsAt - 1);
      expect(view(r, actor).steps[c.stopsAt - 1].result).toBe('failed');
      expect(r.h.sent).toEqual([]);
    });
  }
  it('stops the link security check for an unknown sender, a lost connection and a missing value', () => {
    const at = (change: (t: Telemetry) => void) => { const c = CASES.find((x) => x.id === 'link-security-check')!, r = setup(c); change(r.h.tel); r.runner.start('sim', c.id, FLIGHT); return view(r).current + 1; };
    expect(at((t) => { t.fields.unknownSenders = 1; })).toBe(10);
    expect(at((t) => { t.fields.connected = false; })).toBe(2);
    expect(at((t) => { t.fields.securityBadMac = null; })).toBe(8);
  });
  it('gives each position without commands a run of its own beside those of the others', () => {
    const r = setup(CASES[0]), at = (position: ConsolePosition) => ({ role: 'operator', position }) as const;
    const seen = (position: ConsolePosition) => r.runner.view('sim', at(position)).run?.procedureId ?? null;
    r.h.tel.fields.contact = 'NO';
    expect(r.runner.start('sim', 'link-security-check', at('CYBER'))).toBeNull();
    expect(r.runner.start('sim', 'after-contact-review', at('ANALYSIS'))).toBeNull();
    expect(r.runner.holdsContact('sim')).toBe(false);
    expect(r.runner.start('sim', 'command-link-check', at('COMMS'))).toBeNull();
    expect(r.runner.start('sim', 'link-security-check', at('CYBER'))).toMatch(/already has/);
    expect(['FLIGHT', 'COMMS', 'WALL', 'CYBER', 'ANALYSIS'].map((p) => seen(p as ConsolePosition))).toEqual([null, 'command-link-check', 'command-link-check', 'link-security-check', 'after-contact-review']);
    expect(r.runner.control('sim', 'abort', at('CYBER'))).toBeNull();
    expect(r.runner.holdsContact('sim')).toBe(true);
    expect(r.runner.view('sim', at('ANALYSIS')).run!.state).toBe('waiting-operator');
    expect(r.runner.control('sim', 'dismiss', at('CYBER'))).toBeNull();
    expect(seen('CYBER')).toBeNull(); expect(seen('ANALYSIS')).toBe('after-contact-review');
    expect(r.runner.control('sim', 'abort', at('CYBER'))).toBe('the CYBER position has no procedure run on this target');
  });
  it('lets the clock run in the slot of a position without commands', () => {
    const r = rig([proc([step.wait(5)], { position: 'CYBER' }), proc([step.wait(5)], { id: 'q' })]), cyber = { role: 'operator', position: 'CYBER' } as const;
    r.runner.start('sim', 'p', cyber); r.runner.start('sim', 'q', FLIGHT); r.advance(6000);
    expect(r.runner.view('sim', cyber).run!.state).toBe('completed'); expect(view(r).state).toBe('completed');
    expect(r.runner.view('sim', FLIGHT).reports).toHaveLength(2);
  });
  it('shows a run and a report with link security only to those who see it, also after a restart', () => {
    const r = setup(CASES[0]), at = (position: ConsolePosition) => ({ role: 'operator', position }) as const;
    r.runner.start('sim', 'link-security-check', FLIGHT); r.runner.control('sim', 'abort', FLIGHT);
    r.runner.start('sim', 'link-security-check', at('CYBER')); r.runner.control('sim', 'abort', at('CYBER'));
    const again = new ProcedureRunner((r.runner as any).host, PROCEDURES, { mnemonics: MN });
    for (const p of ['FLIGHT', 'CYBER'] as const) { expect(r.runner.view('sim', at(p)).run).not.toBeNull(); expect(r.runner.view('sim', at(p)).reports).toHaveLength(2); expect(again.view('sim', at(p)).reports).toHaveLength(2); }
    for (const p of ['EPS', 'COMMS', 'PAYLOAD', 'ANALYSIS', 'WALL'] as const) { expect(r.runner.view('sim', at(p))).toEqual({ run: null, others: [], reports: [] }); expect(again.view('sim', at(p)).reports).toEqual([]); }
  });
  it('asks for the newest incomplete picture by its number', () => {
    const c = CASES.find((x) => x.id === 'rest-of-picture')!, r = setup(c);
    r.runner.start('sim', c.id, { role: 'operator', position: 'PAYLOAD' });
    expect(r.h.sent[0].msg).toMatchObject({ name: 'GET_IMAGE', imageId: 7 });
  });
  it('lets a position without commands run only its own procedures, which keep no contact open', () => {
    const r = setup(CASES[0]);
    const cyber = { role: 'operator', position: 'CYBER' } as const, analysis = { role: 'operator', position: 'ANALYSIS' } as const;
    expect(r.runner.start('sim', 'contact-close-out', cyber)).toBe('the CYBER position may not start this procedure');
    expect(r.runner.start('sim', 'link-security-check', analysis)).toBe('the ANALYSIS position may not start this procedure');
    expect(r.runner.start('sim', 'link-security-check', cyber)).toBeNull();
    expect(r.runner.holdsContact('sim')).toBe(false);
    r.runner.control('sim', 'abort', cyber);
    expect(r.runner.start('sim', 'command-link-check', { role: 'operator', position: 'COMMS' })).toBeNull();
    expect(r.runner.holdsContact('sim')).toBe(true);
  });
  it('keeps the link security from a position that does not see it', () => {
    const r = setup(CASES[0]);
    expect(r.runner.start('sim', 'link-security-check', { role: 'operator', position: 'EPS' })).toMatch(/EPS position does not see the link security/);
    expect(r.runner.start('sim', 'link-security-check', FLIGHT)).toBeNull();
  });
});

describe('runs of several positions', () => {
  const at = (position: ConsolePosition, role: 'operator' | 'instructor' = 'operator') => ({ role, position });
  const CHECK = proc([step.say('look'), step.confirm('Ready?', { label: 'Decide' })], { id: 'q', title: 'Q' });
  const PING = proc([step.command({ name: 'PING' }), step.command({ name: 'PING' })], { id: 'ping', title: 'Ping' });
  const SECURITY = proc([step.check('securityAlarm', '==', false, { onFail: 'ask' })], { id: 'sec', title: 'Security', position: 'CYBER' });
  const others = (r: ReturnType<typeof rig>, p: ConsolePosition, role: 'operator' | 'instructor' = 'operator') => r.runner.view('sim', at(p, role)).others;

  it('gives every position its own run, and lists the other active ones with their step', () => {
    const r = rig([proc([step.wait(5)]), CHECK]);
    expect(r.runner.start('sim', 'p', FLIGHT)).toBeNull();
    expect(r.runner.start('sim', 'q', at('EPS'))).toBeNull();
    expect(r.runner.start('sim', 'q', at('COMMS'))).toBeNull();
    expect(r.runner.view('sim', at('EPS')).run!.startedBy.position).toBe('EPS');
    expect(others(r, 'FLIGHT')).toEqual([
      { runId: view(r, at('EPS')).runId, title: 'Q', position: 'EPS', state: 'waiting-operator', step: 2, steps: 2, label: 'Decide', heldBy: null },
      { runId: view(r, at('COMMS')).runId, title: 'Q', position: 'COMMS', state: 'waiting-operator', step: 2, steps: 2, label: 'Decide', heldBy: null }]);
    expect(others(r, 'EPS').map((o) => o.position)).toEqual(['FLIGHT', 'COMMS']);
    expect(r.runner.view('sim', at('PAYLOAD'))).toMatchObject({ run: null, others: [{ position: 'FLIGHT' }, { position: 'EPS' }, { position: 'COMMS' }] });
    expect(r.runner.view('phone', FLIGHT)).toMatchObject({ run: null, others: [] });
    r.advance(6000);
    expect(others(r, 'EPS').map((o) => o.position)).toEqual(['COMMS']);
    expect(view(r, at('FLIGHT')).state).toBe('completed');
  });
  it('counts the instructor as the position it sits at, and keeps its run from an operator there', () => {
    const r = rig([CHECK]);
    r.runner.start('sim', 'q', at('EPS', 'instructor'));
    expect(view(r, at('EPS')).startedBy.role).toBe('instructor');
    expect(r.runner.start('sim', 'q', at('EPS'))).toMatch(/EPS position already has/);
    expect(r.runner.control('sim', 'continue', at('EPS'))).toMatch(/the instructor started this run/);
    expect(r.runner.control('sim', 'continue', at('EPS', 'instructor'))).toBeNull();
    r.runner.start('sim', 'q', at('EPS'));
    expect(r.runner.control('sim', 'continue', at('EPS', 'instructor'))).toBeNull();
  });
  it('lets FLIGHT and the instructor pause, resume and abort the run of another position, and nothing else', () => {
    const r = rig([proc([step.wait(5)]), CHECK]);
    for (const boss of [at('FLIGHT'), at('COMMS', 'instructor')]) {
      r.runner.start('sim', 'p', at('EPS'));
      const id = view(r, at('EPS')).runId, control = (action: Parameters<typeof r.runner.control>[1]) => r.runner.control('sim', action, boss, undefined, id);
      expect(control('pause')).toBeNull(); expect(view(r, at('EPS')).state).toBe('paused');
      for (const action of ['step', 'retry', 'skip', 'continue', 'confirm', 'dismiss'] as const) expect(control(action)).toBe('the run belongs to EPS: you may only pause, resume or abort it');
      expect(control('resume')).toBeNull(); expect(view(r, at('EPS')).state).toBe('running');
      expect(control('abort')).toBeNull(); expect(view(r, at('EPS')).state).toBe('aborted');
      expect(control('abort')).toBe('the run has ended (aborted)');
    }
  });
  it('keeps an operator at FLIGHT from driving the run of an instructor there', () => {
    const r = rig([proc([step.confirm('Go?'), step.command({ name: 'SET_GPS', gpsReceiver: true, gpsReal: true })])]);
    r.runner.start('sim', 'p', at('FLIGHT', 'instructor'));
    for (const action of ['continue', 'confirm', 'skip', 'step', 'retry', 'dismiss'] as const) expect(r.runner.control('sim', action, FLIGHT)).toBe('the instructor started this run: you may only pause, resume or abort it');
    expect(r.h.sent).toEqual([]);
    expect(r.runner.control('sim', 'abort', FLIGHT)).toBeNull();
  });
  it('holds a run from outside until it is let go on, also at a question, and leaves its single steps alone', () => {
    const r = rig([proc([step.wait(5)]), CHECK, PING]);
    const eps = at('EPS'), act = (action: Parameters<typeof r.runner.control>[1]) => r.runner.control('sim', action, FLIGHT, undefined, view(r, eps).runId);
    r.runner.start('sim', 'p', eps); act('pause');
    for (const action of ['resume', 'step', 'skip', 'retry'] as const) expect(r.runner.control('sim', action, eps)).toBe('FLIGHT holds this run: you may only abort it');
    r.advance(60_000); expect(act('resume')).toBeNull(); r.advance(4000); expect(view(r, eps).state).toBe('running');
    r.advance(1500); expect(view(r, eps).state).toBe('completed');
    r.runner.start('sim', 'q', eps); expect(act('pause')).toBeNull();
    expect(view(r, eps)).toMatchObject({ state: 'waiting-operator', heldBy: 'FLIGHT' });
    expect(r.runner.control('sim', 'continue', eps)).toMatch(/FLIGHT holds/);
    expect(act('resume')).toBeNull(); expect(r.runner.control('sim', 'continue', eps)).toBeNull();
    r.runner.start('sim', 'ping', eps, { singleStep: true });
    expect(act('resume')).toMatch(/only a hold from outside/);
    act('pause'); act('resume');
    expect(view(r, eps)).toMatchObject({ state: 'paused', singleStep: true }); expect(r.h.sent).toEqual([]);
  });
  it('lets the instructor end every hold from any seat, and FLIGHT only its own', () => {
    const r = rig([proc([step.wait(5)])]);
    const boss = (p: ConsolePosition) => at(p, 'instructor'), id = (p: ConsolePosition) => view(r, at(p)).runId;
    // Held from COMMS, then the instructor changes seats.
    r.runner.start('sim', 'p', FLIGHT); expect(r.runner.control('sim', 'pause', boss('COMMS'), undefined, id('FLIGHT'))).toBeNull();
    expect(r.runner.control('sim', 'resume', FLIGHT)).toBe('the instructor holds this run: you may only abort it');
    expect(r.runner.control('sim', 'resume', boss('FLIGHT'))).toBeNull(); expect(view(r, FLIGHT)).toMatchObject({ state: 'running', heldBy: null });
    // At the seat of the run itself.
    r.runner.start('sim', 'p', at('EPS')); expect(r.runner.control('sim', 'pause', boss('EPS'))).toBeNull();
    expect(r.runner.control('sim', 'resume', at('EPS'))).toMatch(/instructor holds/);
    expect(r.runner.control('sim', 'resume', FLIGHT, undefined, id('EPS'))).toBe('the instructor holds this run: only the instructor may let it go on');
    expect(r.runner.control('sim', 'abort', at('EPS'))).toBeNull(); expect(view(r, at('EPS'))).toMatchObject({ state: 'aborted', heldBy: null });
    // FLIGHT stops the run that the instructor started there.
    r.runner.control('sim', 'abort', FLIGHT); r.runner.start('sim', 'p', boss('FLIGHT'));
    expect(r.runner.control('sim', 'pause', FLIGHT)).toBeNull(); expect(r.runner.control('sim', 'resume', boss('FLIGHT'))).toBeNull();
    expect(view(r, FLIGHT).state).toBe('running');
  });
  it('lets the instructor take over a hold of FLIGHT, also at the seat of the run', () => {
    for (const [role, seat] of [['operator', 'EPS'], ['operator', 'COMMS'], ['instructor', 'EPS']] as const) {
      const r = rig([proc([step.wait(5)])]), boss = at(seat, 'instructor');
      r.runner.start('sim', 'p', at('EPS', role)); const id = view(r, at('EPS')).runId;
      expect(r.runner.control('sim', 'pause', FLIGHT, undefined, id)).toBeNull();
      if (seat === 'EPS') expect(r.runner.control('sim', 'skip', boss)).toBe('FLIGHT holds this run: you may only resume or abort it');
      expect(r.runner.control('sim', 'pause', boss, undefined, id)).toBeNull();
      expect(r.runner.control('sim', 'pause', boss, undefined, id)).toBe('the instructor holds this run already');
      expect(r.runner.control('sim', 'resume', FLIGHT, undefined, id)).toMatch(/only the instructor/);
      expect(r.runner.control('sim', 'resume', boss, undefined, id)).toBeNull(); expect(view(r, at('EPS'))).toMatchObject({ state: 'running', heldBy: null });
    }
  });
  it('does not name the position of a hidden run that keeps a command back', () => {
    const r = rig([proc([step.check('securityAlarm', '!=', true), step.command({ name: 'SET_MODE', mode: 1 })], { id: 'hidden' }), proc([step.command({ name: 'CAPTURE' })], { id: 'pic' })]);
    r.h.tel.fields.securityAlarm = false;
    r.runner.start('sim', 'hidden', at('EPS', 'instructor')); r.runner.start('sim', 'pic', at('COMMS', 'instructor')); r.runner.control('sim', 'abort', at('COMMS', 'instructor'));
    r.runner.start('sim', 'pic', at('PAYLOAD', 'instructor'));
    expect(view(r, at('PAYLOAD')).steps[0].detail).toMatch(/^another position commands the craft/);
  });
  it('lets one run at a time change the craft, and never keeps SAFE or a PING back', () => {
    const PICTURE = proc([step.command({ name: 'CAPTURE' }), step.command({ name: 'LIST_IMAGES' })], { id: 'pic' });
    const r = rig([PICTURE, PING, proc([step.command({ name: 'SET_MODE', mode: 1 })], { id: 'nominal' }), proc([step.command({ name: 'SET_MODE', mode: 0 })], { id: 'safe' }),
      proc([step.command({ name: 'SET_EQUIPMENT', item: 1, setting: 2 })], { id: 'heater' })]);
    const names = () => r.h.sent.map((s) => (s.msg as { name: string }).name);
    r.runner.start('sim', 'pic', at('PAYLOAD')); r.runner.start('sim', 'pic', FLIGHT);
    expect(names()).toEqual(['CAPTURE']);
    expect(view(r, FLIGHT).steps[0]).toMatchObject({ result: 'failed', detail: 'PAYLOAD commands the craft with another procedure: retry when that one has ended, or ask FLIGHT to abort it' });
    r.runner.control('sim', 'abort', FLIGHT);
    r.runner.start('sim', 'nominal', FLIGHT); expect(names()).toEqual(['CAPTURE']);
    r.runner.start('sim', 'ping', at('COMMS')); r.runner.start('sim', 'heater', at('EPS')); expect(names()).toEqual(['CAPTURE', 'PING', 'SET_EQUIPMENT']);
    r.fin(100); r.fin(103); expect(view(r, at('PAYLOAD')).state).toBe('completed');
    expect(r.runner.control('sim', 'retry', FLIGHT)).toBeNull(); expect(names().at(-1)).toBe('SET_MODE');
    r.runner.control('sim', 'abort', FLIGHT);
    r.runner.start('sim', 'pic', at('PAYLOAD')); r.runner.start('sim', 'safe', FLIGHT); r.runner.control('sim', 'confirm', FLIGHT, 'SAFE');
    expect(r.h.sent.at(-1)!.msg).toMatchObject({ name: 'SET_MODE', mode: 0 });
  });
  it('controls the own run without a run id, and refuses the run of another position to everybody else', () => {
    const r = rig([proc([step.wait(5)])]);
    r.runner.start('sim', 'p', FLIGHT); r.runner.start('sim', 'p', at('EPS'));
    const flight = view(r, FLIGHT).runId, eps = view(r, at('EPS')).runId;
    expect(r.runner.control('sim', 'pause', FLIGHT)).toBeNull();
    expect(view(r, FLIGHT).state).toBe('paused'); expect(view(r, at('EPS')).state).toBe('running');
    expect(r.runner.control('sim', 'pause', at('EPS'), undefined, eps)).toBeNull();
    expect(r.runner.control('sim', 'abort', at('EPS'), undefined, flight)).toBe('only FLIGHT or the instructor may control this run');
    expect(r.runner.control('sim', 'abort', at('COMMS'), undefined, eps)).toBe('only EPS, FLIGHT or the instructor may control this run');
    expect(r.runner.control('sim', 'abort', at('COMMS'))).toBe('the COMMS position has no procedure run on this target');
    expect(r.runner.control('sim', 'abort', FLIGHT, undefined, 'nope')).toBe('there is no such procedure run on this target');
    expect(r.runner.control('phone', 'abort', FLIGHT, undefined, eps)).toBe('there is no such procedure run on this target');
  });
  it('does not name a hidden run in the answer to a control without a run id', () => {
    const r = rig([SECURITY]);
    r.runner.start('sim', 'sec', at('EPS', 'instructor'));
    expect(r.runner.view('sim', at('EPS')).run).toBeNull();
    expect(r.runner.control('sim', 'pause', at('EPS'))).toBe('the EPS position has no procedure run on this target');
  });
  it('hides a run with link security from positions that do not see it, and FLIGHT may abort it', () => {
    const r = rig([CHECK, SECURITY]); r.h.tel.fields.securityAlarm = true;
    r.runner.start('sim', 'sec', at('CYBER')); r.runner.start('sim', 'q', at('ANALYSIS', 'instructor'));
    const id = view(r, at('CYBER')).runId;
    for (const p of ['EPS', 'COMMS', 'PAYLOAD'] as const) {
      expect(others(r, p).map((o) => o.position)).toEqual(['ANALYSIS']);
      expect(r.runner.control('sim', 'abort', at(p), undefined, id)).toBe('there is no such procedure run on this target');
    }
    expect(others(r, 'EPS', 'instructor').map((o) => o.position)).toEqual(['CYBER', 'ANALYSIS']);
    expect(others(r, 'FLIGHT').map((o) => o.position)).toEqual(['CYBER', 'ANALYSIS']);
    expect(r.runner.control('sim', 'abort', FLIGHT, undefined, id)).toBeNull();
    expect(view(r, at('CYBER')).state).toBe('aborted');
    // started by the instructor at EPS: the operator there learns only that the place is taken
    r.runner.start('sim', 'sec', at('EPS', 'instructor'));
    expect(r.runner.view('sim', at('EPS')).run).toBeNull();
    expect(r.runner.start('sim', 'q', at('EPS'))).toBe('the EPS position already has a procedure running on sim');
  });
  it('shows the wall the run of FLIGHT, else the newest one it may see, and the rest as others', () => {
    const r = rig([CHECK, SECURITY]); r.h.tel.fields.securityAlarm = true;
    const wall = () => { const v = r.runner.view('sim', at('WALL')); return [v.run?.startedBy.position ?? null, v.others.map((o) => o.position)]; };
    r.runner.start('sim', 'sec', at('CYBER')); expect(wall()).toEqual([null, []]);
    r.runner.start('sim', 'q', FLIGHT); r.runner.start('sim', 'q', at('EPS')); r.runner.start('sim', 'q', at('COMMS'));
    expect(wall()).toEqual(['FLIGHT', ['EPS', 'COMMS']]);
    r.runner.control('sim', 'abort', FLIGHT); expect(wall()).toEqual(['COMMS', ['EPS']]);
    r.runner.control('sim', 'abort', at('COMMS')); expect(wall()).toEqual(['EPS', []]);
    r.runner.control('sim', 'abort', at('EPS')); expect(wall()).toEqual(['COMMS', []]); // all ended: the newest stays on the wall
  });
  it('holds the contact while any run of a position with commands goes on', () => {
    const r = rig([proc([step.wait(60)]), proc([step.check('mode', '==', 'SAFE')], { id: 'fails' })]);
    r.runner.start('sim', 'fails', FLIGHT); expect(r.runner.holdsContact('sim')).toBe(false);
    r.runner.start('sim', 'p', at('EPS')); r.runner.start('sim', 'p', at('COMMS'));
    expect(r.runner.holdsContact('sim')).toBe(true); expect(r.runner.holdsContact('phone')).toBe(false);
    r.runner.control('sim', 'abort', at('EPS')); expect(r.runner.holdsContact('sim')).toBe(true);
    r.runner.control('sim', 'abort', at('COMMS')); expect(r.runner.holdsContact('sim')).toBe(false);
  });
  it('gives each run the result of its own command, with one command per run in flight', () => {
    const r = rig([PING]);
    r.runner.start('sim', 'ping', FLIGHT); r.runner.start('sim', 'ping', at('COMMS')); r.advance(1000);
    expect(r.h.sent.map((s) => s.position)).toEqual(['FLIGHT', 'COMMS']);
    const ids = (a: ReturnType<typeof at>) => view(r, a).steps.map((s) => s.commandIds);
    expect([ids(FLIGHT), ids(at('COMMS'))]).toEqual([[[100], []], [[101], []]]);
    r.fin(101);
    expect(view(r, at('COMMS')).current).toBe(1); expect(view(r, FLIGHT).current).toBe(0);
    r.fin(100, 'rejected');
    expect(view(r, FLIGHT).state).toBe('failed'); expect(view(r, at('COMMS')).state).toBe('running');
    r.fin(102);
    expect(view(r, at('COMMS')).state).toBe('completed'); expect(view(r, FLIGHT).state).toBe('failed');
    r.runner.control('sim', 'abort', FLIGHT);
    expect(r.runner.view('sim', FLIGHT).reports.map((x) => [x.startedBy, x.outcome])).toEqual([[expect.stringContaining('FLIGHT'), 'aborted'], [expect.stringContaining('COMMS'), 'completed']]);
  });
  it('refuses a command outside the authority of its own position only', () => {
    const r = rig([proc([step.command({ name: 'CAPTURE' })])]);
    r.runner.start('sim', 'p', at('PAYLOAD')); r.runner.start('sim', 'p', at('EPS'));
    expect(view(r, at('EPS')).state).toBe('failed'); expect(view(r, at('PAYLOAD')).state).toBe('running');
  });
});
