import { describe, expect, it } from 'vitest';
import type { ClientMessage, CommandMessage, ConsolePosition, Role } from '../src/api';
import { checkAgainstPlan, CommandPlans, MAX_PLAN_CHANGES, MAX_PLAN_COMMANDS, MAX_PLANS } from '../src/commandPlan';
import type { CommandPlansSnapshot, PlanChange, PlanResult } from '../src/commandPlan';
import type { CommandHeader, CommandSet } from '../src/commanding';
import { mayApprovePlans } from '../src/positions';

const OPS: Record<string, number> = { PING: 1, SET_MODE: 2, GET_IMAGE: 3, SET_GPS: 9 };
/** A made-up mission: SET_MODE mode 0 needs a confirmation, SET_GPS belongs to the instructor, EPS may only send PING. */
const set: CommandSet<CommandHeader> = {
  read(m: ClientMessage) {
    if (m.type !== 'command' || !(m.name in OPS)) return null;
    const args: Record<string, number> = m.name === 'GET_IMAGE' ? { imageId: m.imageId ?? -1 } : m.name === 'SET_MODE' ? { mode: m.mode ?? -1 } : {};
    return {
      opcode: OPS[m.name], name: m.name, args, badArguments: args.imageId === -1, unconfirmed: m.mode === 0 && m.confirmed !== true,
      authority: (_role, position) => (position === 'EPS' && m.name !== 'PING' ? 'not at EPS' : null), packet: (h) => h,
    };
  },
  resendAuthority: () => null, neverHeld: () => false, encode: () => new Uint8Array(0), instructorOps: new Set([9]), sequenceCounts: 1000,
};
const PING: CommandMessage = { type: 'command', name: 'PING' }, image = (imageId: number): CommandMessage => ({ type: 'command', name: 'GET_IMAGE', imageId });
const PASS = { startMs: 10_000, endMs: 20_000 };

function rig(saved?: CommandPlansSnapshot, commands = set) {
  const h = { t: 1000, passes: { p1: { ...PASS } } as Record<string, { startMs: number; endMs: number }> };
  const plans = new CommandPlans(commands, { now: () => h.t++, pass: (id) => (Object.hasOwn(h.passes, id) ? h.passes[id] : null) }, saved);
  const act = (m: object, position: ConsolePosition = 'COMMS', role: Role = 'operator'): PlanResult => plans.act(role, position, { passId: 'p1', ...m });
  const done = (r: PlanResult): PlanChange => { if ('refused' in r) throw new Error(r.refused); return r.change; };
  return {
    h, plans, act, done,
    create: (command: unknown = PING, startMs = 11_000, endMs = 12_000, position?: ConsolePosition) => done(act({ action: 'create', command, startMs, endMs }, position)).after!.id,
    approve: (position: ConsolePosition = 'FLIGHT') => done(act({ action: 'approve', draftNumber: plans.view('p1')!.draftNumber }, position)),
    plan: () => plans.view('p1')!,
  };
}

describe('a command plan', () => {
  it('records who creates, changes, cancels and deletes a command, with the command before and after', () => {
    const r = rig(), id = r.create(image(4));
    const next = r.done(r.act({ action: 'change', id, command: image(5), endMs: 13_000 }, 'PAYLOAD')).after!.id;
    r.done(r.act({ action: 'cancel', id: next, reason: 'camera is off' }, 'FLIGHT'));
    r.done(r.act({ action: 'delete', id: next }, 'COMMS'));
    const first = { id, name: 'GET_IMAGE', args: { imageId: 4 }, startMs: 11_000, endMs: 12_000, cancelled: false }, second = { ...first, id: next, args: { imageId: 5 }, endMs: 13_000 };
    expect(r.plan().changes.map(({ atMs: _, ...c }) => c)).toEqual([
      { number: 1, role: 'operator', position: 'COMMS', action: 'create', before: null, after: first },
      { number: 2, role: 'operator', position: 'PAYLOAD', action: 'change', before: first, after: second },
      { number: 3, role: 'operator', position: 'FLIGHT', action: 'cancel', before: second, after: { ...second, cancelled: true }, reason: 'camera is off' },
      { number: 4, role: 'operator', position: 'COMMS', action: 'delete', before: { ...second, cancelled: true }, after: null },
    ]);
    expect(r.plan().draft).toEqual([]);
  });
  it('is in force only as approved, until the next approval or a withdrawal', () => {
    const r = rig(), a = r.create();
    expect(r.plans.inForce('p1')).toBeNull();
    r.approve();
    r.done(r.act({ action: 'cancel', id: a, reason: 'x' }));
    r.create(image(1));
    expect(r.plans.inForce('p1')).toMatchObject({ revision: 1, commands: [{ id: a, cancelled: false }] });
    r.approve();
    expect(r.plans.inForce('p1')).toMatchObject({ revision: 2, commands: [{ id: a, cancelled: true }, { name: 'GET_IMAGE' }] });
    expect(r.done(r.act({ action: 'withdraw', reason: 'wrong file' }, 'FLIGHT'))).toMatchObject({ revision: 2, reason: 'wrong file' });
    expect(r.plans.inForce('p1')).toBeNull();
    expect(r.act({ action: 'withdraw', reason: 'x' }, 'FLIGHT')).toEqual({ refused: 'no command plan is in force for this pass' });
    // The same draft can come back, as a revision of its own.
    r.approve();
    expect(r.plan().revisions.map((x) => x.revision)).toEqual([1, 2, 3]);
  });
  it('is not approved with a change that the approver did not see, nor twice', () => {
    const r = rig(); r.create();
    const { draftNumber } = r.plan();
    r.create(image(1));
    expect(r.act({ action: 'approve', draftNumber }, 'FLIGHT')).toEqual({ refused: 'the draft changed since you saw it: read it again' });
    r.approve();
    expect(r.act({ action: 'approve', draftNumber: r.plan().draftNumber }, 'FLIGHT')).toEqual({ refused: 'revision 1 is in force and nothing changed since' });
  });
  it('says when the approver made changes to it', () => {
    const r = rig(); r.create(); r.approve();
    const own = r.create(PING, 11_000, 12_000, 'FLIGHT'); r.approve();
    r.done(r.act({ action: 'withdraw', reason: 'x' }, 'FLIGHT')); r.approve();
    r.create(); r.approve();
    r.done(r.act({ action: 'change', id: own, endMs: 12_500 })); r.approve();
    expect(r.plan().revisions.map((x) => x.ownChanges)).toEqual([false, true, true, true, false]);
  });
  it('gives a changed command a new number, and keeps the number when only the time changes', () => {
    const r = rig(), id = r.create();
    expect(r.done(r.act({ action: 'change', id, endMs: 13_000 })).after!.id).toBe(id);
    const next = r.done(r.act({ action: 'change', id, command: image(1) })).after!.id;
    expect(next).not.toBe(id); expect(r.plan().draft.map((c) => c.id)).toEqual([next]); r.approve();
    expect(checkAgainstPlan(r.plans.inForce('p1'), { name: 'GET_IMAGE', args: { imageId: 1 }, atMs: 11_000 }, [id])).toHaveProperty('planned');
    expect(r.act({ action: 'delete', id })).toEqual({ refused: 'there is no such command in the plan' });
  });
  it('can lose a command that is no longer valid, and is not approved with it', () => {
    const old = rig(), id = old.create(image(1)), kept = old.create(PING);
    const without: CommandSet<CommandHeader>[] = [
      { ...set, read: (m) => (m.type === 'command' && m.name === 'GET_IMAGE' ? null : set.read(m)) }, { ...set, instructorOps: new Set([3, 9]) },
    ];
    for (const commands of without) {
      const r = rig(old.plans.snapshot(), commands);
      expect(r.act({ action: 'approve', draftNumber: 2 }, 'FLIGHT')).toEqual({ refused: `command ${id} (GET_IMAGE) is no longer a valid command: cancel or delete it` });
      expect(r.act({ action: 'delete', id })).toMatchObject({ refused: 'only FLIGHT or the instructor may take out a command that is no longer valid', report: {} });
      expect(r.act({ action: 'change', id, endMs: 13_000 }, 'FLIGHT')).toHaveProperty('refused');
      r.done(r.act({ action: 'cancel', id, reason: 'gone' }, 'FLIGHT')); r.approve();
      r.done(r.act({ action: 'delete', id }, 'FLIGHT'));
      expect(r.plan().draft.map((c) => c.id)).toEqual([kept]);
    }
    const strict = rig(old.plans.snapshot(), { ...set, read: (m) => { const q = set.read(m); return q && { ...q, badArguments: q.name === 'GET_IMAGE' }; } });
    expect(strict.act({ action: 'approve', draftNumber: 2 }, 'FLIGHT')).toHaveProperty('refused');
    strict.done(strict.act({ action: 'delete', id })); strict.approve();
  });
  it('is archived with its record after the pass, which makes room', () => {
    const r = rig(); r.create();
    expect(r.plans.archive('p1')).toBeNull(); expect(r.plans.archive('p2')).toBeNull();
    const plan = r.plan(); r.h.t = PASS.endMs + 1;
    expect(r.plans.archive('p1')).toEqual(plan);
    expect(r.plans.passIds()).toEqual([]);
    r.h.t = 1000; r.create(); delete r.h.passes.p1;
    expect(r.plans.archive('p1')).not.toBeNull();
  });
  it('stays the same after a restart, and a view cannot change it', () => {
    const r = rig(), id = r.create(image(1)); r.approve();
    r.plan().draft[0].args.imageId = 99; r.plans.inForce('p1')!.commands[0].name = 'x';
    const again = rig(JSON.parse(JSON.stringify(r.plans.snapshot())));
    expect(again.plan()).toEqual(r.plan());
    expect(again.plan().draft[0].args).toEqual({ imageId: 1 });
    expect(again.create()).toBe(id + 1);
    expect(again.act({ action: 'delete', id }, 'EPS')).toMatchObject({ refused: 'not at EPS' });
  });
});

describe('a refused change', () => {
  it('names the rule, changes nothing, and is reported when the authority is missing', () => {
    const r = rig(), id = r.create(image(1));
    const before = r.plans.snapshot(), window = { startMs: 11_000, endMs: 12_000 };
    const cases: [object, ConsolePosition, string, boolean][] = [
      [{ action: 'approve', draftNumber: 1 }, 'COMMS', 'only FLIGHT or the instructor may approve a command plan', true],
      [{ action: 'withdraw', reason: 'x' }, 'CYBER', 'only FLIGHT or the instructor may withdraw a command plan', true],
      [{ action: 'create', command: PING, ...window }, 'WALL', 'the wall display is read-only', true],
      [{ action: 'create', command: image(1), ...window }, 'EPS', 'not at EPS', true],
      [{ action: 'cancel', id, reason: 'x' }, 'EPS', 'not at EPS', true],
      [{ action: 'change', id, command: PING }, 'EPS', 'not at EPS', true],
      [{ action: 'create', command: { type: 'command', name: 'SET_GPS' }, ...window }, 'FLIGHT', 'instructor commands cannot be planned', true],
      [{ action: 'create', command: { type: 'command', name: 'SET_MODE', mode: 0 }, ...window }, 'FLIGHT', 'hazardous command needs the typed confirmation', false],
      [{ action: 'create', command: { type: 'command', name: 'GET_IMAGE' }, ...window }, 'FLIGHT', 'bad arguments', false],
      [{ action: 'create', command: { type: 'command_hold' }, ...window }, 'FLIGHT', 'not a command', false],
      [{ action: 'create', command: null, ...window }, 'FLIGHT', 'not a command', false],
      [{ action: 'create', command: PING, startMs: 9000, endMs: 12_000 }, 'FLIGHT', 'the time is outside the pass', false],
      [{ action: 'create', command: PING, startMs: 13_000, endMs: 12_000 }, 'FLIGHT', 'bad arguments', false],
      [{ action: 'create', command: PING, startMs: '11000', endMs: 12_000 }, 'FLIGHT', 'bad arguments', false],
      [{ action: 'create', command: PING, ...window, passId: 'p2' }, 'FLIGHT', 'there is no such pass', false],
      [{ action: 'create', command: PING, ...window, passId: 7 }, 'FLIGHT', 'bad arguments', false],
      [{ action: 'cancel', id }, 'FLIGHT', 'a reason is needed', false],
      [{ action: 'cancel', id: 99, reason: 'x' }, 'FLIGHT', 'there is no such command in the plan', false],
      [{ action: 'change', id }, 'FLIGHT', 'nothing changes', false],
      [{ action: 'erase', id }, 'FLIGHT', 'bad arguments', false],
    ];
    for (const [m, position, refused, reported] of cases) {
      const result = r.act(m, position);
      expect(result).toMatchObject({ refused });
      expect('report' in result, refused).toBe(reported);
    }
    expect(r.plans.act('operator', 'FLIGHT', null)).toEqual({ refused: 'bad arguments' });
    expect(r.plans.snapshot()).toEqual(before);
  });
  it('comes for a time that is over', () => {
    const r = rig(), id = r.create(); r.h.t = 12_001;
    expect(r.act({ action: 'create', command: PING, startMs: 11_000, endMs: 12_000 })).toEqual({ refused: 'the time is over' });
    expect(r.act({ action: 'change', id, startMs: 10_500 })).toEqual({ refused: 'the time is over' });
    r.done(r.act({ action: 'change', id, endMs: 13_000 }));
  });
  it('comes after the end of the pass, and when the pass moved away from a command', () => {
    const r = rig(), id = r.create();
    r.h.passes.p1 = { startMs: 11_500, endMs: 21_500 };
    expect(r.act({ action: 'approve', draftNumber: 1 }, 'FLIGHT')).toEqual({ refused: 'command 1 (PING) is outside the pass' });
    r.done(r.act({ action: 'change', id, startMs: 11_500 })); r.approve();
    r.h.t = 21_501;
    expect(r.act({ action: 'delete', id })).toEqual({ refused: 'the pass is over' });
    expect(r.act({ action: 'withdraw', reason: 'late' }, 'FLIGHT')).toHaveProperty('change');
  });
  it('comes at each limit, and a full plan can still be withdrawn', () => {
    const r = rig();
    for (let i = 0; i < MAX_PLAN_COMMANDS; i++) r.create();
    expect(r.act({ action: 'create', command: PING, startMs: 11_000, endMs: 12_000 })).toEqual({ refused: `a command plan holds at most ${MAX_PLAN_COMMANDS} commands` });
    r.approve();
    let end = 12_000, last: PlanResult;
    do { r.h.t = 1000; last = r.act({ action: 'change', id: 1, endMs: ++end }); } while ('change' in last);
    expect(last.refused).toBe(`a command plan takes at most ${MAX_PLAN_CHANGES} changes`);
    const full = r.plans.snapshot();
    expect(r.act({ action: 'change', id: 1, command: image(1) })).toHaveProperty('refused'); expect(r.plans.snapshot()).toEqual(full);
    r.done(r.act({ action: 'withdraw', reason: 'full' }, 'FLIGHT'));
    expect(r.plan().changes).toHaveLength(MAX_PLAN_CHANGES);
    for (let i = 2; i <= MAX_PLANS + 1; i++) r.h.passes[`p${i}`] = PASS;
    const make = (i: number): PlanResult => { r.h.t = 1000; return r.act({ action: 'create', passId: `p${i}`, command: PING, startMs: 11_000, endMs: 12_000 }); };
    for (let i = 2; i <= MAX_PLANS; i++) r.done(make(i));
    expect(make(MAX_PLANS + 1)).toEqual({ refused: `there are already ${MAX_PLANS} command plans` });
    r.h.t = PASS.endMs + 1; r.plans.archive('p2'); r.done(make(MAX_PLANS + 1));
  });
  it('is decided by the position and the role', () => {
    const positions: ConsolePosition[] = ['FLIGHT', 'EPS', 'COMMS', 'PAYLOAD', 'CYBER', 'ANALYSIS', 'WALL'];
    expect(positions.filter((p) => mayApprovePlans('operator', p))).toEqual(['FLIGHT']);
    expect(positions.filter((p) => mayApprovePlans('instructor', p))).toEqual(positions.slice(0, -1));
  });
});

describe('a command against the plan', () => {
  it('is found once in its time, or gets the reason why not', () => {
    const r = rig(), wide = r.create(PING, 11_000, 15_000), narrow = r.create(PING, 11_000, 12_000), gone = r.create(image(3));
    r.create(image(4), 14_000, 15_000); r.done(r.act({ action: 'cancel', id: gone, reason: 'x' })); r.approve();
    const plan = r.plans.inForce('p1'), check = (name: string, args: Record<string, number>, atMs: number, sent?: number[]) => { const c = checkAgainstPlan(plan, { name, args, atMs }, sent); return 'planned' in c ? c.planned.id : c.reason; };
    expect(check('PING', {}, 11_000)).toBe(narrow);
    expect(check('PING', {}, 12_000, [narrow])).toBe(wide);
    expect(check('PING', {}, 12_000, [narrow, wide])).toBe('already sent');
    expect(check('PING', {}, 10_999)).toBe('too early'); expect(check('PING', {}, 15_001)).toBe('too late');
    expect(check('GET_IMAGE', { imageId: 3 }, 11_000)).toBe('cancelled');
    expect(check('GET_IMAGE', { imageId: 5 }, 11_000)).toBe('other arguments');
    expect(check('GET_IMAGE', { imageId: 4, more: 1 }, 14_000)).toBe('other arguments');
    expect(check('SET_MODE', { mode: 1 }, 11_000)).toBe('not in the plan');
    expect(checkAgainstPlan(null, { name: 'PING', args: {}, atMs: 0 })).toEqual({ reason: 'no approved plan' });
  });
});
