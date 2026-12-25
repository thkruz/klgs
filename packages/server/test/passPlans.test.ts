import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KLSAT_COMMANDS } from '@klgs/mission-klsat/commands';
import { SequenceCounter, encode } from '@klgs/mission-klsat/codec';
import type { CommandMessage, ConsolePosition, Role } from '@klgs/mission/api';
import type { PassWindow } from '@klgs/mission/commandPlan';
import { Ground } from '../src/ground';
import { PassPlans, scheduleWindows } from '../src/passPlans';
import { startServer } from '../src/app';

const START = Date.UTC(2026, 11, 19, 6), MIN = 60_000;
const PING: CommandMessage = { type: 'command', name: 'PING' }, SAFE: CommandMessage = { type: 'command', name: 'SET_MODE', mode: 0, confirmed: true };
const PICTURE: CommandMessage = { type: 'command', name: 'GET_IMAGE', imageId: 2 };

function plans(windows: PassWindow[], saved?: ConstructorParameters<typeof PassPlans>[2]) {
  const at = { now: START, windows }, p = new PassPlans(KLSAT_COMMANDS, { now: () => at.now, windows: () => at.windows }, saved);
  const add = (passId: string, command: CommandMessage, startMs: number, endMs: number) => p.act('operator', 'FLIGHT', { action: 'create', passId, command, startMs, endMs });
  const approve = (passId: string) => p.act('operator', 'FLIGHT', { action: 'approve', passId, draftNumber: p.plan(passId)!.draftNumber });
  return { at, p, add, approve };
}
const FIRST = { startMs: START, endMs: START + 10 * MIN }, SECOND = { startMs: START + 90 * MIN, endMs: START + 100 * MIN };

describe('the plans of the passes of one target', () => {
  it('reads the passes of a schedule, also those cut by its ends', () => {
    const s = (contact: boolean, ...events: [number, string][]) => scheduleWindows({ startUtcMs: 0, validForS: 100, initial: { contact }, events: events.map(([tS, kind]) => ({ tS, kind })) });
    expect(s(true, [10, 'LOS'], [20, 'CAPTURE'], [50, 'AOS'])).toEqual([{ startMs: 0, endMs: 10_000 }, { startMs: 50_000, endMs: 100_000 }]);
    expect(s(false, [10, 'AOS'], [20, 'LOS'])).toEqual([{ startMs: 10_000, endMs: 20_000 }]); expect(s(false)).toEqual([]);
  });
  it('keeps the plan of a pass that a new prediction moves', () => {
    const { at, p, add, approve } = plans([FIRST, SECOND]), id = p.view().passes[1].id;
    expect(id).toBe('pass-20261219T0730Z'); expect(add(id, PING, SECOND.startMs, SECOND.endMs)).toHaveProperty('change'); expect(approve(id)).toHaveProperty('change');
    expect(p.view().passes[1].plan).toMatchObject({ inForce: 1, moved: false, changes: 2 });
    at.windows = [FIRST, { startMs: SECOND.startMs + 2 * MIN, endMs: SECOND.endMs + 2 * MIN }];
    expect(p.view().passes[1]).toMatchObject({ id, startMs: SECOND.startMs + 2 * MIN, plan: { moved: true } });
    expect(p.scheduleSent()).toEqual([]);
    at.windows = [FIRST, { startMs: SECOND.startMs + 11 * MIN, endMs: SECOND.endMs + 11 * MIN }]; expect(p.view().passes[1].id).toBe(id);
  });
  it('never gives two passes one id', () => {
    const at = (a: number, b: number) => ({ startMs: START + a * MIN, endMs: START + b * MIN });
    const { at: host, p, add } = plans([at(90, 100)]), id = p.view().passes[0].id; add(id, PING, at(90, 100).startMs, at(90, 100).endMs);
    host.windows = [at(99, 109)]; p.scheduleSent(); host.windows = [at(90, 98), at(105, 115)];
    expect(p.view().passes.map((x) => [x.id, !!x.plan])).toEqual([[`${id}-2`, false], [id, true]]);
    // The one with the suffix gets its own plan and keeps its id.
    expect(add(`${id}-2`, PING, at(90, 98).startMs, at(90, 98).endMs)).toHaveProperty('change'); expect(p.scheduleSent()).toEqual([]);
    expect(p.view().passes.map((x) => [x.id, x.plan?.changes])).toEqual([[`${id}-2`, 1], [id, 1]]);
    host.windows = [at(200, 200.2), at(200.5, 210)]; const same = p.view().passes.map((x) => x.id); expect(same[1]).toBe(`${same[0]}-2`);
  });
  it('gives a plan to the pass with the most time in common', () => {
    const at = (a: number, b: number) => ({ startMs: START + a * MIN, endMs: START + b * MIN });
    const { at: host, p, add } = plans([at(0, 10), at(12, 22)]), [a, b] = p.view().passes.map((x) => x.id);
    add(a, PING, at(0, 10).startMs, at(0, 10).endMs); add(b, PING, at(12, 22).startMs, at(12, 22).endMs);
    host.windows = [at(9, 21)]; expect(p.view().passes.map((x) => x.id)).toEqual([b]); expect(p.scheduleSent().map((x) => x.passId)).toEqual([a]);
  });
  it('gives back the plans whose pass is gone, and counts nothing as sent after a new upload', () => {
    const { at, p, add, approve } = plans([FIRST, SECOND]), [a, b] = p.view().passes.map((x) => x.id);
    add(a, PING, FIRST.startMs, FIRST.endMs); approve(a); add(b, PING, SECOND.startMs, SECOND.endMs);
    expect(p.sent({ name: 'PING', args: {} })).toEqual({ passId: a, revision: 1, id: 1 }); expect(p.sent({ name: 'PING', args: {} })).toEqual({ passId: a, revision: 1, reason: 'already sent' });
    at.windows = [FIRST]; expect(p.scheduleSent().map((x) => x.passId)).toEqual([b]); expect(p.plan(b)).toBeNull(); expect(p.plan(a)!.sent).toEqual([]);
    expect(p.sent({ name: 'PING', args: {} })).toHaveProperty('id', 1);
  });
  it('keeps every plan when only the time moves, and what was sent until the clock is back before the pass', () => {
    const { at, p, add, approve } = plans([FIRST, SECOND]), [a, b] = p.view().passes.map((x) => x.id);
    add(a, PING, FIRST.startMs, FIRST.endMs); approve(a); add(b, PING, SECOND.startMs, SECOND.endMs); at.now = FIRST.startMs + MIN; p.sent({ name: 'PING', args: {} });
    at.windows = [{ startMs: at.now, endMs: FIRST.endMs }]; expect(p.scheduleSent(true)).toEqual([]); expect(p.plan(a)!.sent).toEqual([1]); expect(p.plan(b)).not.toBeNull();
    at.windows = [SECOND]; at.now = FIRST.endMs + MIN; expect(p.scheduleSent(true)).toEqual([]); expect(p.view().passes.map((x) => [x.id, x.plan?.changes])).toEqual([[b, 1]]);
    at.windows = [FIRST, SECOND]; at.now = FIRST.startMs - MIN; p.scheduleSent(true); expect(p.plan(a)!.sent).toEqual([]); expect(p.view().passes.map((x) => x.id)).toEqual([a, b]);
  });
  it('says nothing outside a pass, or before a plan is approved', () => {
    const { at, p, add, approve } = plans([FIRST]), id = p.view().passes[0].id;
    expect(p.sent({ name: 'PING', args: {} })).toBeNull(); add(id, PING, FIRST.startMs, FIRST.endMs); expect(p.sent({ name: 'PING', args: {} })).toBeNull();
    approve(id); at.now = FIRST.endMs + 1; expect(p.sent({ name: 'PING', args: {} })).toBeNull();
  });
  it('goes on from what it saved', () => {
    const { p, add, approve } = plans([FIRST]), id = p.view().passes[0].id; add(id, PING, FIRST.startMs, FIRST.endMs); approve(id); p.sent({ name: 'PING', args: {} });
    const again = plans([FIRST], JSON.parse(JSON.stringify(p.snapshot()))); expect(again.p.plan(id)).toEqual(p.plan(id)); expect(again.p.sent({ name: 'PING', args: {} })).toHaveProperty('reason', 'already sent');
  });
});

const hello = JSON.parse(JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/protocol/hello-fixtures.json'), 'utf8')).find((f: { name: string }) => f.name === 'hello-sim-klsat-2').text);
delete hello.craft.radio; // no modeled radio link: every frame arrives
const dirs: string[] = [];
const folder = () => { const d = mkdtempSync(join(tmpdir(), 'klgs-plans-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const schedulesDir = join(__dirname, '..', 'schedules');

function session(dir = folder()) {
  let t = START; const seq = new SequenceCounter();
  const g = new Ground({ sessionsDir: dir, schedulesDir, port: 0, hosts: [], liveSchedule: true, ootkVersion: 'test', now: () => t });
  const link = { send: () => undefined, close: () => undefined };
  g.flightConnected('sim', link); g.flightText('sim', JSON.stringify(hello));
  const ch = { physical: null, simulated: 50, effective: 50, source: 2, policy: 1, quality: 0, sampleAgeMs: 0 };
  let zero = t;
  const rate = () => (g.snapshot('operator', 0, 'FLIGHT').view!.schedule?.rate ?? 1);
  const hk = () => g.flightBinary('sim', encode({ utcMs: t, playback: false, kind: 'housekeeping', seq: seq.next(1), mode: 1, missionElapsedS: Math.round((t - zero) / 1000 * rate()), contact: 1, sun: 2, linkMode: 1, channels: Array(7).fill(ch), imageCount: 0, lastImageId: 0, commandsAccepted: 0, commandsRejected: 0 } as never));
  hk();
  const say = (m: Parameters<Ground['handleMessage']>[1], position: ConsolePosition = 'FLIGHT', role: Role = 'operator') => g.handleMessage(role, m, position);
  const view = () => g.snapshot('operator', 0, 'FLIGHT').view!;
  return { g, dir, say, view, upload: () => { expect(g.sendSchedule('sim')).toBe(true); zero = t; hk(); }, step: (ms: number) => { t += ms; hk(); },
    security: () => g.snapshot('operator', 0, 'CYBER').security!.filter((e) => e.kind === 'off_plan').map((e) => e.text),
    lines: (file: string) => readFileSync(join(dir, g.missionId, file), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) };
}

describe('what became of a planned command', () => {
  type Record = ReturnType<NonNullable<ConstructorParameters<typeof PassPlans>[1]['record']>>;
  const answer = (stage: string, extra: object = {}) => ({ stage, reason: null, sends: 1, ...extra }) as Record;
  function tried(saved?: ConstructorParameters<typeof PassPlans>[2]) {
    const records = new Map<number, Record>();
    const p = new PassPlans(KLSAT_COMMANDS, { now: () => START, windows: () => [FIRST], record: (id) => records.get(id) }, saved);
    const passId = p.passes()[0].id;
    const approve = () => p.act('operator', 'FLIGHT', { action: 'approve', passId, draftNumber: p.plan(passId)?.draftNumber ?? 0 });
    const add = () => p.act('operator', 'FLIGHT', { action: 'create', passId, command: PING, ...FIRST });
    return { p, records, passId, add, approve };
  }
  const ping = { name: 'PING', args: {} };

  it('lets a rejection stand that a duplicate repeats, but takes no completion back', () => {
    const r = tried(); r.add(); r.approve(); r.p.sent(ping, 7);
    r.records.set(7, answer('accepted')); r.p.refresh();
    r.records.set(7, answer('rejected', { reason: 'DUPLICATE' }));
    expect(r.p.plan(r.passId)).toMatchObject({ sent: [], results: [{ result: 'rejected' }] });
  });
  it('shows a first send that did not go out as failed, and lets it go again', () => {
    const r = tried(); r.add(); r.approve(); r.p.sent(ping, 7);
    r.records.set(7, answer('sent', { link: { state: 'not-sent' } }));
    expect(r.p.plan(r.passId)).toMatchObject({ sent: [], results: [{ result: 'failed' }], complete: false });
    expect(r.p.resendRefusal(7)).toBeNull();
    expect(r.p.sent(ping, 8)).toMatchObject({ id: 1 });
    expect(r.p.resendRefusal(7)).toMatch(/tried again/u);
    const after = tried(r.p.snapshot());
    expect(after.p.resendRefusal(7)).toMatch(/tried again/u); expect(after.p.resendRefusal(8)).toBeNull();
  });
  it('never frees a replaced command again: not by a new schedule, by a time before the pass, or by a pass that is gone', () => {
    const at = { now: START, windows: [FIRST, SECOND] }, p = new PassPlans(KLSAT_COMMANDS, { now: () => at.now, windows: () => at.windows, record: (id) => (id === 7 ? answer('sent', { link: { state: 'not-sent' } }) : undefined) });
    const passId = p.passes()[0].id; p.act('operator', 'FLIGHT', { action: 'create', passId, command: PING, ...FIRST });
    p.act('operator', 'FLIGHT', { action: 'approve', passId, draftNumber: p.plan(passId)!.draftNumber });
    p.sent(ping, 7); p.sent(ping, 8);
    const kept = () => { expect(p.resendRefusal(7)).toMatch(/tried again/u); expect(p.resendRefusal(8)).toBeNull(); };
    at.now = START - MIN; p.scheduleSent(true); kept();
    p.scheduleSent(); kept();
    at.windows = [SECOND]; p.scheduleSent(); expect(p.plan(passId)).toBeNull(); kept();
  });
  it.each([['a new schedule', false], ['a time before the pass', true]])('marks a command also when %s came before its replacement', (_, moved) => {
    const r = tried(), at = { now: START }; const p = new PassPlans(KLSAT_COMMANDS, { now: () => at.now, windows: () => [FIRST], record: () => undefined }, r.p.snapshot());
    p.act('operator', 'FLIGHT', { action: 'create', passId: r.passId, command: PING, ...FIRST }); p.act('operator', 'FLIGHT', { action: 'approve', passId: r.passId, draftNumber: p.plan(r.passId)!.draftNumber });
    p.sent(ping, 7); if (moved) at.now = START - MIN; p.scheduleSent(moved); at.now = START;
    expect(p.resendRefusal(7)).toBeNull(); // nothing took its place yet
    const later = new PassPlans(KLSAT_COMMANDS, { now: () => at.now, windows: () => [FIRST] }, p.snapshot());
    expect(later.sent(ping, 8)).toMatchObject({ id: 1 });
    expect(later.resendRefusal(7)).toMatch(/tried again/u); expect(later.resendRefusal(8)).toBeNull();
  });
  it('reads the replaced commands of a file that has them with the passes', () => {
    const r = tried(); r.add(); r.approve(); r.p.sent(ping, 7);
    const { replaced: _, ...older } = r.p.snapshot(); Object.assign(older.known[0], { replaced: [7] });
    expect(tried(older).p.resendRefusal(7)).toMatch(/tried again/u);
  });
  it('reads a file from before results were kept', () => {
    const r = tried(); r.add(); r.approve(); r.p.sent(ping, 7);
    const saved = r.p.snapshot();
    for (const k of saved.known) delete k.results;
    expect(tried(saved).p.plan(r.passId)).toMatchObject({ sent: [1], results: [], complete: false });
  });
  it('is never complete without a command', () => {
    const r = tried(); r.add(); expect(r.p.act('operator', 'FLIGHT', { action: 'delete', passId: r.passId, id: 1 })).toHaveProperty('change'); r.approve();
    expect(r.p.plan(r.passId)).toMatchObject({ inForce: 1, results: [], complete: false });
  });
});

describe('command plans in a ground session', () => {
  it('compares each command that goes out with the plan in force and stops none', () => {
    const r = session(); r.upload();
    const plan = r.view().commandPlans!, pass = plan.passes.find((p) => p.startMs <= plan.nowMs && plan.nowMs <= p.endMs)!;
    expect(pass, 'the demo schedule starts in a pass').toBeTruthy();
    const add = (command: CommandMessage) => r.say({ type: 'command_plan', action: 'create', passId: pass.id, command, startMs: plan.nowMs, endMs: pass.endMs });
    expect(add(PING)).toBeNull(); expect(add(PICTURE)).toBeNull();
    expect(r.say({ type: 'command_plan', action: 'approve', passId: pass.id, draftNumber: 2 }, 'EPS')).toMatch(/only FLIGHT/u);
    expect(r.say({ type: 'command_plan', action: 'approve', passId: pass.id, draftNumber: 2 }, 'WALL')).toMatch(/read-only/u);
    expect(r.say({ type: 'command_plan', action: 'approve', passId: pass.id, draftNumber: 2 })).toBeNull();
    for (const m of [PING, PICTURE, PING, SAFE]) expect(r.say(m)).toBeNull();
    const tried = r.view().commandAudit.filter((a) => !a.auto).reverse(), of = { passId: pass.id, revision: 1 };
    expect(tried.map((a) => [a.name, a.outcome, a.plan])).toEqual([
      ['PING', 'sent', { ...of, id: 1 }], ['GET_IMAGE', 'sent', { ...of, id: 2 }], ['PING', 'sent', { ...of, reason: 'already sent' }], ['SET_MODE', 'sent', { ...of, reason: 'not in the plan' }]]);
    // Making the spacecraft safe is no security event.
    expect(r.security()).toEqual(['Sent PING outside plan revision 1: already sent']);
    expect(r.say({ type: 'resend', commandId: tried[0].commandId })).toBeNull(); expect(r.view().commandAudit[0]).not.toHaveProperty('plan'); expect(r.security()).toHaveLength(1);
    expect(r.lines('events.jsonl').filter((e) => e.kind === 'command_plan').map((e) => e.detail.action)).toEqual(['create', 'create', 'approve']);
    expect(r.view().commandPlans!.passes.find((p) => p.id === pass.id)!.plan).toMatchObject({ sent: [1, 2], inForce: 1 });

    const saved = session(r.dir); expect(saved.g.resumed).toBe(true); expect(saved.g.commandPlan('sim', pass.id)).toEqual(r.g.commandPlan('sim', pass.id));
    // The same schedule again: the pass is flown again from its start.
    r.step(5000); r.upload(); expect(r.g.commandPlan('sim', pass.id)!.sent).toEqual([]);
  });
  it('lets only planned commands out when the plan is enforced, and always the safe mode', () => {
    const r = session(); r.upload(); r.g.setPlanEnforced('sim', true); expect(r.view().commandPlans!.enforced).toBe(true);
    const plan = r.view().commandPlans!, pass = plan.passes.find((p) => p.startMs <= plan.nowMs && plan.nowMs <= p.endMs)!;
    expect(r.say(PING)).toBe('PING refused: only planned commands may go out, and this pass has no approved plan'); expect(r.say(SAFE)).toBeNull();
    r.say({ type: 'command_plan', action: 'create', passId: pass.id, command: PING, startMs: plan.nowMs, endMs: pass.endMs }); r.say({ type: 'command_plan', action: 'approve', passId: pass.id, draftNumber: 1 });
    expect(r.say(PING)).toBeNull(); expect(r.say(PING)).toBe('PING refused: only planned commands may go out: already sent'); expect(r.say(PICTURE)).toBe('GET_IMAGE refused: only planned commands may go out: not in the plan');
    expect(r.view().commandAudit[0]).toMatchObject({ name: 'GET_IMAGE', outcome: 'refused', rule: 'plan' });
    expect(r.view().commandPlans!.passes.find((p) => p.id === pass.id)!.plan!.sent).toEqual([1]);
    expect(r.say({ type: 'command', name: 'SET_FAULT', fault: 1, active: true } as never, 'FLIGHT', 'instructor')).toBeNull();
    const again = session(r.dir); expect(again.view().commandPlans!.enforced).toBe(true);
    r.g.setPlanEnforced('sim', false); expect(r.say(PING)).toBeNull();
  });
  it('does not count a command that the spacecraft rejects as sent, and shows what became of each', () => {
    const r = session(); r.upload(); r.g.setPlanEnforced('sim', true);
    const plan = r.view().commandPlans!, pass = plan.passes.find((p) => p.startMs <= plan.nowMs && plan.nowMs <= p.endMs)!;
    for (const command of [PING, PICTURE]) r.say({ type: 'command_plan', action: 'create', passId: pass.id, command, startMs: plan.nowMs, endMs: pass.endMs });
    r.say({ type: 'command_plan', action: 'approve', passId: pass.id, draftNumber: 2 });
    const state = () => r.view().commandPlans!.passes.find((p) => p.id === pass.id)!.plan!;
    const last = () => r.view().commandAudit[0].commandId;
    let seq = 0;
    const answer = (commandId: number, stage: number, reason = 0) => r.g.flightBinary('sim', encode({ utcMs: START, playback: false, kind: 'verification', seq: seq++, commandId, stage, reason, payload: { type: 'none' } }));
    expect(r.say(PING)).toBeNull(); const ping = last();
    expect(state()).toMatchObject({ sent: [1], results: [{ id: 1, commandId: ping, result: 'sent' }], complete: false });
    answer(ping, 1); expect(state().results).toEqual([{ id: 1, commandId: ping, result: 'accepted' }]);
    answer(ping, 2); expect(state().results![0].result).toBe('completed');
    expect(r.say(PICTURE)).toBeNull(); const rejected = last();
    answer(rejected, 3, 3);
    expect(state()).toMatchObject({ sent: [1], results: [{ id: 1, result: 'completed' }, { id: 2, commandId: rejected, result: 'rejected' }], complete: false });
    expect(session(r.dir).g.commandPlan('sim', pass.id)).toMatchObject({ sent: [1], complete: false });
    // It did not count, so the planned command may go again.
    expect(r.say(PICTURE)).toBeNull(); const again = last();
    expect(state()).toMatchObject({ sent: [1, 2], results: [{ id: 1 }, { id: 2, commandId: again, result: 'sent' }] });
    answer(again, 1); answer(again, 2);
    expect(state().complete).toBe(true);
    // A second copy that the spacecraft turns away takes nothing back.
    answer(again, 3, 5);
    expect(state()).toMatchObject({ sent: [1, 2], complete: true });
  });
  it('does not take the mission clock of the old schedule after an upload', () => {
    const r = session(); r.upload(); r.g.flightText('sim', JSON.stringify({ type: 'schedule_ack', missionId: r.g.missionId }));
    const zero = r.view().commandPlans!.nowMs, now = () => r.view().commandPlans!.nowMs - zero;
    r.step(20_000); const later = now(); expect(later).toBeGreaterThanOrEqual(20_000);
    r.g.sendSchedule('sim'); expect(now()).toBe(0); r.step(200); expect(now()).toBeLessThan(later / 2); // this packet still has the old clock
    r.g.flightText('sim', JSON.stringify({ type: 'schedule_ack', missionId: r.g.missionId })); r.step(200); expect(now()).toBeGreaterThan(later);
    // The answer never came: after ten seconds the clock of the craft counts again.
    r.g.sendSchedule('sim'); r.step(10_000); expect(now()).toBeGreaterThan(later + 9000);
  });
  it('can plan before the first upload', () => {
    const r = session(), { nowMs, passes } = r.view().commandPlans!, pass = passes[0];
    expect(nowMs).toBeLessThanOrEqual(pass.endMs);
    expect(r.say({ type: 'command_plan', action: 'create', passId: pass.id, command: PING, startMs: pass.startMs, endMs: pass.endMs })).toBeNull();
    r.upload(); expect(r.g.commandPlan('sim', pass.id)!.draft).toHaveLength(1);
  });
  it('gives every pass of the uploaded schedule, with its clock', () => {
    const r = session(); expect(r.g.passRecord('sim')).toBeNull(); r.upload();
    r.g.flightText('sim', JSON.stringify({ type: 'schedule_ack', missionId: r.g.missionId }));
    const before = r.g.passRecord('sim')!, shown = r.view().commandPlans!.passes.map((p) => p.id);
    expect(before).toMatchObject({ sentAtMs: START, ackAtMs: START, nowMs: before.startUtcMs, contacts: null }); expect(before.passes.map((p) => p.id)).toEqual(expect.arrayContaining(shown));
    const first = before.passes[0]; r.step((first.endMs - before.startUtcMs) / before.rate + 5000);
    const after = r.g.passRecord('sim')!; expect(after.nowMs).toBeGreaterThan(first.endMs);
    expect(r.view().commandPlans!.passes.map((p) => p.id)).not.toContain(first.id); expect(after.passes).toEqual(before.passes);
    expect(r.g.passRecord('phone')).toBeNull();
  });
  it('lets the host program answer requests of its own, from this computer only', async () => {
    const srv = await startServer({ port: 0, sessionsDir: folder(), schedulesDir, liveSchedule: false,
      routes: (req, res, url, ground) => { if (url.pathname === '/api/bad') throw new Error('in the host'); if (url.pathname === '/api/half') { res.write('half'); throw new Error('later'); }
        if (url.pathname !== '/api/own') return false; res.end(`${req.method} ${ground.missionId}`); return true; } });
    try {
      const at = (path: string, init?: RequestInit) => fetch(`http://localhost:${srv.port}${path}`, init);
      expect(await (await at('/api/own')).text()).toBe(`GET ${srv.ground.missionId}`); expect(await (await at('/api/own', { method: 'POST' })).text()).toMatch(/^POST /u);
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      expect((await at('/api/bad')).status).toBe(500); await expect(at('/api/half').then((r) => r.text())).rejects.toThrow(); expect(log).toHaveBeenCalledTimes(2); log.mockRestore();
      expect((await at('/api/own', { headers: { origin: 'http://elsewhere.test' } })).status).toBe(403);
      expect((await at('/api/state')).status).toBe(200); expect((await at('/api/state', { method: 'POST' })).status).toBe(405);
    } finally { await srv.close(); }
  });
  it('gives a whole plan over HTTP', async () => {
    const srv = await startServer({ port: 0, sessionsDir: folder(), schedulesDir, liveSchedule: false });
    try {
      const get = (q: string) => fetch(`http://localhost:${srv.port}/api/plan?${q}`);
      srv.ground.flightConnected('sim', { send: () => undefined, close: () => undefined }); srv.ground.flightText('sim', JSON.stringify(hello));
      const pass = srv.ground.snapshot('operator', 0, 'FLIGHT').view!.commandPlans!.passes[0];
      expect((await get(`target=sim&pass=${pass.id}`)).status).toBe(404);
      expect(srv.ground.handleMessage('operator', { type: 'command_plan', action: 'create', passId: pass.id, command: PING, startMs: pass.startMs, endMs: pass.endMs })).toBeNull();
      expect(await (await get(`target=sim&pass=${pass.id}`)).json()).toMatchObject({ passId: pass.id, draft: [{ name: 'PING' }], changes: [{ action: 'create' }], sent: [] });
      expect((await get(`target=phone&pass=${pass.id}`)).status).toBe(404);
    } finally { await srv.close(); }
  });
});
