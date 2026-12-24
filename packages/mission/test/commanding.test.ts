import { describe, expect, it } from 'vitest';
import { COMMAND_LOG_SIZE, CommandIds, Commanding, operatorAudit } from '../src/commanding';
import type { CommandHeader, CommandHost, CommandLink, CommandSet, CommandingSnapshot } from '../src/commanding';
import type { ClientMessage, CommandRecord } from '../src/api';

interface TestCommand extends CommandHeader { op: number; imageId?: number; parts?: number[] }
const OPS: Record<string, number> = { PING: 1, SET_MODE: 2, GET_IMAGE: 3 };
const FAULT = 9;

/** A made-up mission: PING, SET_MODE (mode 0 needs a confirmation), GET_IMAGE and an instructor's fault. EPS may only send PING. */
const set: CommandSet<TestCommand> = {
  read(m: ClientMessage) {
    if (m.type === 'fault') return { opcode: FAULT, name: 'FAULT', args: { fault: m.fault }, badArguments: m.fault < 0, unconfirmed: false, authority: () => null, packet: (h) => ({ ...h, op: FAULT }) };
    if (m.type !== 'command' || !(m.name in OPS)) return null;
    const op = OPS[m.name];
    const args: Record<string, number> = m.name === 'GET_IMAGE' ? { imageId: m.imageId ?? -1 } : m.name === 'SET_MODE' ? { mode: m.mode ?? -1 } : {};
    return {
      opcode: op, name: m.name, args, badArguments: args.imageId === -1 || args.mode === -1, unconfirmed: m.mode === 0 && m.confirmed !== true,
      authority: (_role, position) => (position === 'EPS' && m.name !== 'PING' ? 'not at EPS' : null), packet: (h) => ({ ...h, op, ...(args.imageId ? { imageId: args.imageId } : {}) }),
    };
  },
  resendAuthority: (rec, _role, position) => (position === 'EPS' && rec.name !== 'PING' ? 'not at EPS' : null),
  neverHeld: (op, args) => op === 2 && args.mode === 0,
  encode: (c) => Uint8Array.of(c.op, c.seq, c.commandId & 255),
  instructorOps: new Set([FAULT]), sequenceCounts: 4,
};
const PING: ClientMessage = { type: 'command', name: 'PING' };
const SAFE: ClientMessage = { type: 'command', name: 'SET_MODE', mode: 0 };

function rig(o: { link?: Partial<CommandLink>; prepare?: CommandHost<TestCommand>['prepare']; saved?: CommandingSnapshot<TestCommand> } = {}) {
  const h = { t: 1000, id: 50, link: { disabled: null, connected: true, linkMode: 'MISSION', inContact: true, ...o.link } as CommandLink, sent: [] as { bytes: number[]; cmd: TestCommand }[], events: [] as [string, Record<string, unknown>][] };
  const c = new Commanding<TestCommand>('sim', set, {
    now: () => h.t, nextId: () => h.id++, link: () => h.link, prepare: o.prepare,
    send: (bytes, cmd) => { h.sent.push({ bytes: [...bytes], cmd }); }, event: (kind, detail) => { h.events.push([kind, detail]); },
  }, o.saved);
  return { h, c };
}
const report = (commandId: number, stage: string, reason: string | null = null) => ({ commandId, stage, reason, duplicate: reason === 'DUPLICATE', payloadText: null });

describe('sending a command', () => {
  it('numbers it, logs it and sends the encoded bytes once', () => {
    const { h, c } = rig();
    const rec = c.issue('operator', PING, { position: 'COMMS' })!;
    expect(rec).toMatchObject({ commandId: 50, name: 'PING', opcode: 1, channel: 'operator', target: 'sim', issuedAtMs: 1000, stage: 'sent', sends: 1, sentBy: 'operator', sentAt: 'COMMS', stages: [{ stage: 'sent', t: 1000 }] });
    expect(h.sent).toEqual([{ bytes: [1, 0, 50], cmd: { op: 1, seq: 0, utcMs: 1000, commandId: 50 } }]);
    expect(h.events).toEqual([['command_sent', { commandId: 50, name: 'PING', args: {}, sends: 1, auto: undefined, role: 'operator', position: 'COMMS' }]]);
    expect(c.records).toEqual([rec]);
  });
  it('counts the sequence up to the limit of the mission and starts again at 0', () => {
    const { h, c } = rig();
    for (let i = 0; i < 6; i++) c.issue('operator', PING);
    expect(h.sent.map((s) => s.cmd.seq)).toEqual([0, 1, 2, 3, 0, 1]);
  });
  it('a message that is not a command uses no number and leaves no record', () => {
    const { h, c } = rig();
    expect(c.issue('operator', { type: 'poll' })).toBeNull();
    expect(h.id).toBe(50); expect(c.records).toHaveLength(0);
  });
  it('the host can complete a command before it goes out, and a resend keeps that content', () => {
    const { h, c } = rig({ prepare: (cmd, rec) => { if (cmd.imageId) { cmd.parts = [4, 5]; rec.args.chunks = 2; } } });
    const rec = c.issue('operator', { type: 'command', name: 'GET_IMAGE', imageId: 7 })!;
    c.resend('operator', rec.commandId);
    expect(rec.args).toEqual({ imageId: 7, chunks: 2 }); expect(h.sent.map((s) => s.cmd.parts)).toEqual([[4, 5], [4, 5]]);
  });
  it('marks a command the ground or a procedure sent', () => {
    const { c } = rig(); const procedure = { id: 'p', step: 2, runId: 'r' };
    expect(c.issue('operator', PING, { auto: true })).toMatchObject({ auto: true, sentAt: 'FLIGHT' });
    expect(c.issue('operator', PING, { procedure })).toMatchObject({ auto: undefined, procedure });
  });
  it('drops the oldest record when the log is full', () => {
    const { c } = rig();
    for (let i = 0; i <= COMMAND_LOG_SIZE; i++) c.issue('operator', PING);
    expect(c.records).toHaveLength(COMMAND_LOG_SIZE); expect(c.records[0].commandId).toBe(51); expect(c.resend('operator', 50)).toBeNull();
  });
});

describe('log size', () => {
  it('forgets the sent copy of a command together with its record', () => {
    const { c } = rig();
    for (let i = 0; i <= COMMAND_LOG_SIZE; i++) c.issue('operator', PING);
    expect(c.snapshot().sent.map((s) => s.commandId)).toEqual(c.records.map((r) => r.commandId));
  });
  it('holds for the records of commands from elsewhere too', () => {
    const { c } = rig();
    for (let i = 0; i <= COMMAND_LOG_SIZE; i++) c.verify(report(1000 + i, 'completed'));
    expect(c.records).toHaveLength(COMMAND_LOG_SIZE); expect(c.records[0].commandId).toBe(1001);
  });
});

describe('an instructor command that left the log', () => {
  it('is still known after a restart', () => {
    const { c } = rig();
    const first = c.issue('instructor', { type: 'fault', fault: 1 } as ClientMessage)!.commandId;
    for (let i = 0; i < COMMAND_LOG_SIZE; i++) c.issue('instructor', { type: 'fault', fault: 1 } as ClientMessage);
    expect(c.find(first)).toBeUndefined();
    const after = rig({ saved: JSON.parse(JSON.stringify(c.snapshot())) as CommandingSnapshot<TestCommand> }).c;
    expect(after.fromInstructor(first)).toBe(true);
    expect(after.verify(report(first, 'completed'))).toMatchObject({ name: 'FAULT', channel: 'instructor' });
    expect(after.find(first)).toBeUndefined(); expect(after.records).toEqual(c.records);
  });
});

describe('refusing a command', () => {
  it('logs the refusal, uses a number and sends nothing', () => {
    const { h, c } = rig({ link: { inContact: false } });
    const rec = c.issue('operator', PING)!; const reason = 'no contact (ground refused, MISSION link mode)';
    expect(rec).toMatchObject({ commandId: 50, stage: 'refused', reason, sends: 0, stages: [{ stage: 'sent', t: 1000 }, { stage: 'refused', t: 1000, reason }] });
    expect(h.sent).toHaveLength(0); expect(h.id).toBe(51); expect(h.events).toEqual([['command_refused', { commandId: 50, name: 'PING', args: {}, reason, role: 'operator', position: 'FLIGHT' }]]);
    h.link.inContact = true; c.issue('operator', PING);
    expect(h.sent[0].cmd.seq).toBe(0); // a refused command uses no sequence count
  });
  it('gives the first reason: authority, arguments, confirmation, then the target', () => {
    const { h, c } = rig({ link: { connected: false, inContact: false } });
    const reason = (m: ClientMessage, position: 'EPS' | 'FLIGHT' = 'FLIGHT') => c.issue('operator', m, { position })!.reason;
    expect(reason({ type: 'command', name: 'SET_MODE' }, 'EPS')).toBe('not at EPS');
    expect(reason({ type: 'command', name: 'SET_MODE' })).toBe('bad arguments');
    expect(reason(SAFE)).toBe('hazardous command needs the typed confirmation');
    expect(reason({ ...SAFE, confirmed: true } as ClientMessage)).toBe('target not connected');
    h.link.connected = true; expect(reason(PING)).toMatch(/^no contact/u);
    h.link.linkMode = 'ENGINEERING'; expect(reason(PING)).toBeNull();
    h.link.disabled = 'a recording'; expect(reason(PING)).toBe('a recording');
  });
  it('authority and confirmation do not apply to a command the ground sends itself; arguments and contact do', () => {
    const { h, c } = rig();
    expect(c.issue('operator', SAFE, { auto: true, position: 'EPS' })!.stage).toBe('sent');
    expect(c.issue('operator', { type: 'command', name: 'SET_MODE' }, { auto: true })!.reason).toBe('bad arguments');
    h.link.inContact = false; expect(c.issue('operator', PING, { auto: true })!.stage).toBe('refused');
  });
  it('instructor commands need the role and no contact', () => {
    const { c } = rig({ link: { inContact: false } }); const fault: ClientMessage = { type: 'fault', fault: 1, active: true };
    expect(c.issue('operator', fault)).toMatchObject({ channel: 'instructor', reason: 'instructor command' });
    expect(c.issue('instructor', fault)).toMatchObject({ channel: 'instructor', stage: 'sent', sends: 1 });
  });
});

describe('resend', () => {
  it('sends the same id again with a new sequence count and adds no record', () => {
    const { h, c } = rig(); const rec = c.issue('operator', PING)!; h.t = 9000;
    expect(c.resend('operator', rec.commandId)).toEqual({ record: rec, refused: null });
    expect(h.sent.map((s) => s.cmd)).toEqual([{ op: 1, seq: 0, utcMs: 1000, commandId: 50 }, { op: 1, seq: 1, utcMs: 1000, commandId: 50 }]);
    expect(rec.sends).toBe(2); expect(c.records).toHaveLength(1);
  });
  it('a refusal is an event only: the record keeps its stage', () => {
    const { h, c } = rig(); const rec = c.issue('operator', { type: 'command', name: 'SET_MODE', mode: 1 })!;
    expect(c.resend('operator', rec.commandId, 'EPS')).toEqual({ record: rec, refused: 'not at EPS' });
    expect(h.events.at(-1)).toEqual(['command_refused', { commandId: 50, name: 'SET_MODE', args: { mode: 1 }, reason: 'not at EPS', resend: true, role: 'operator', position: 'EPS' }]);
    h.link.inContact = false; c.resend('operator', rec.commandId);
    expect(h.events.at(-1)![1].reason).toMatch(/^no contact/u); expect(rec).toMatchObject({ stage: 'sent', sends: 1 });
  });
  it('does nothing for an unknown or refused command', () => {
    const { h, c } = rig(); const refused = c.issue('operator', SAFE)!;
    expect(c.resend('operator', 999)).toBeNull(); expect(c.resend('operator', refused.commandId)).toBeNull(); expect(h.sent).toHaveLength(0);
  });
});

describe('verification', () => {
  it('follows the stages with the time each arrived', () => {
    const { h, c } = rig(); const rec = c.issue('operator', PING)!;
    h.t = 1200; expect(c.verify(report(50, 'accepted'))).toBe(rec);
    h.t = 1300; c.verify({ ...report(50, 'completed'), payloadText: 'image 3' });
    expect(rec).toMatchObject({ stage: 'completed', payloadText: 'image 3', updatedAtMs: 1300, duplicate: false });
    expect(rec.stages.map((s) => [s.stage, s.t])).toEqual([['sent', 1000], ['accepted', 1200], ['completed', 1300]]);
  });
  it('keeps the reason of a rejection, and a duplicate stays marked and keeps its text', () => {
    const { c } = rig(); const rec = c.issue('operator', PING)!;
    c.verify({ ...report(50, 'completed'), payloadText: 'done' }); c.verify(report(50, 'rejected', 'DUPLICATE'));
    expect(rec).toMatchObject({ stage: 'rejected', reason: 'DUPLICATE', duplicate: true, payloadText: 'done' });
    c.verify(report(50, 'completed')); expect(rec).toMatchObject({ reason: null, duplicate: true });
  });
  it('a command from elsewhere gets its own record and can not be sent again', () => {
    const { h, c } = rig(); const rec = c.verify(report(7, 'completed'));
    expect(rec).toMatchObject({ commandId: 7, name: '(not issued by this ground)', opcode: 0, sends: 0, stage: 'completed' });
    expect(c.find(7)).toBe(rec); expect(c.resend('instructor', 7)).toBeNull(); expect(h.sent).toHaveLength(0);
  });
});

describe('state', () => {
  it('a snapshot is plain data that continues the log, the sequence and the resends', () => {
    const a = rig(); const rec = a.c.issue('operator', { type: 'command', name: 'GET_IMAGE', imageId: 7 })!;
    const saved = JSON.parse(JSON.stringify(a.c.snapshot())) as CommandingSnapshot<TestCommand>;
    a.c.verify(report(50, 'completed'));
    const b = rig({ saved }); expect((b.c.find(50) as CommandRecord).stage).toBe('sent');
    b.c.resend('operator', rec.commandId);
    expect(b.h.sent[0].cmd).toEqual({ op: 3, seq: 1, utcMs: 1000, commandId: 50, imageId: 7 });
    expect(saved.records[0].sends).toBe(1); // the caller's copy is not touched
  });
  it('command ids follow the start time, so a restart does not use an id again', () => {
    const epoch = Date.UTC(2026, 0, 1); const ids = new CommandIds(epoch + 10_000);
    expect([ids.next(), ids.next()]).toEqual([160, 161]); expect(new CommandIds(epoch + 11_000).next()).toBe(176);
    const last = new CommandIds(2 ** 28 * 1000 - 1000, 0); for (let i = 0; i < 16; i++) last.next();
    expect(last.next()).toBe(0); // ids are 32 bits
  });
  it('command ids skip to a saved number and never go back', () => {
    const a = new CommandIds(10_000, 0); a.next();
    const b = new CommandIds(0, 0); b.skipTo(a.upcoming); expect(b.next()).toBe(161);
    b.skipTo(5); expect(b.next()).toBe(162);
  });
});

describe('attempts', () => {
  it('has a row for every send, resend and refusal, with the console that tried', () => {
    const { h, c } = rig(); const id = c.issue('operator', PING, { position: 'COMMS' })!.commandId;
    h.t = 2000; c.resend('instructor', id, 'FLIGHT');
    c.issue('operator', { type: 'command', name: 'SET_MODE', mode: 1 }, { position: 'EPS' });
    h.link.inContact = false; c.resend('operator', id, 'EPS');
    expect(c.attempts.map((a) => [a.atMs, a.commandId, a.role, a.position, a.resend, a.outcome, a.reason])).toEqual([
      [1000, 50, 'operator', 'COMMS', false, 'sent', null], [2000, 50, 'instructor', 'FLIGHT', true, 'sent', null],
      [2000, 51, 'operator', 'EPS', false, 'refused', 'not at EPS'], [2000, 50, 'operator', 'EPS', true, 'refused', 'no contact (ground refused, MISSION link mode)']]);
    expect(h.events[1][1]).toMatchObject({ role: 'instructor', position: 'FLIGHT', resend: true, sends: 2 });
  });
  it('keeps a limited number', () => {
    const { c } = rig(); const id = c.issue('operator', PING)!.commandId;
    for (let i = 0; i < COMMAND_LOG_SIZE; i++) c.resend('operator', id);
    expect(c.attempts).toHaveLength(COMMAND_LOG_SIZE); expect(c.attempts[0].resend).toBe(true);
  });
  it('shows operators that somebody tried an instructor command, not which one, and nothing the instructor did', () => {
    const { c } = rig(); const fault: ClientMessage = { type: 'fault', fault: 1, active: true };
    c.issue('instructor', fault); c.issue('operator', fault, { position: 'PAYLOAD' }); c.issue('instructor', PING);
    expect(operatorAudit(c.attempts).map((a) => [a.name, a.args, a.role, a.position])).toEqual([['PING', {}, 'instructor', 'FLIGHT'], ['instructor command', {}, 'operator', 'PAYLOAD']]);
  });
});

describe('command hold', () => {
  const held = 'commands are on hold (CYBER: strange uplink)';
  const onHold = () => { const r = rig(); expect(r.c.placeHold('operator', 'CYBER', '  strange uplink ')).toBeNull(); return r; };
  it('belongs to CYBER and the instructor, and needs a reason', () => {
    const { h, c } = rig();
    for (const p of ['FLIGHT', 'COMMS', 'ANALYSIS', 'WALL'] as const) expect(c.placeHold('operator', p, 'x')).toMatch(/only the CYBER/u);
    for (const why of [undefined, '  ', 7]) expect(c.placeHold('operator', 'CYBER', why)).toMatch(/needs a reason/u);
    expect(c.hold).toBeNull(); expect(c.liftHold('operator', 'CYBER')).toMatch(/not on hold/u); expect(h.events).toHaveLength(0);
    expect(c.placeHold('operator', 'CYBER', 'strange uplink')).toBeNull();
    expect(c.hold).toEqual({ placedAtMs: 1000, role: 'operator', position: 'CYBER', reason: 'strange uplink' });
    expect(c.liftHold('operator', 'FLIGHT')).toMatch(/only the CYBER/u); expect(c.liftHold('instructor', 'FLIGHT', 'clear')).toBeNull();
    expect(c.hold).toBeNull(); expect(c.issue('operator', PING)!.stage).toBe('sent');
    expect(h.events.slice(0, 2)).toEqual([['command_hold', { action: 'place', role: 'operator', position: 'CYBER', reason: 'strange uplink' }], ['command_hold', { action: 'lift', role: 'instructor', position: 'FLIGHT', reason: 'clear' }]]);
  });
  it('stops a command, a resend, a procedure step and what the ground sends itself', () => {
    const { h, c } = rig(); const id = c.issue('operator', PING)!.commandId; c.placeHold('operator', 'CYBER', 'strange uplink');
    expect(c.issue('operator', PING)!.reason).toBe(held); expect(c.issue('instructor', PING)!.reason).toBe(held);
    expect(c.resend('operator', id)!.refused).toBe(held); expect(c.issue('operator', PING, { auto: true })!.reason).toBe(held);
    expect(c.issue('operator', PING, { procedure: { id: 'p', step: 1, runId: 'r' } })!.reason).toBe(held);
    expect(h.sent).toHaveLength(1);
  });
  it('never stops the safe mode, first or again, nor what the instructor does to the simulator', () => {
    const { h, c } = onHold(); const safe = c.issue('operator', { ...SAFE, confirmed: true } as ClientMessage)!;
    expect(safe.stage).toBe('sent'); expect(c.resend('operator', safe.commandId)!.refused).toBeNull();
    expect(c.issue('operator', { type: 'command', name: 'SET_MODE', mode: 1 })!.reason).toBe(held);
    expect(c.issue('instructor', { type: 'fault', fault: 1, active: true })!.stage).toBe('sent'); expect(h.sent).toHaveLength(3);
  });
  it('lets FLIGHT send one command through it with a logged reason, and nobody else', () => {
    const { h, c } = onHold(); const over = { holdOverride: 'battery is low' };
    expect(c.issue('operator', PING, { position: 'COMMS', ...over })!.reason).toMatch(/only the FLIGHT/u);
    expect(c.issue('operator', PING, { position: 'CYBER', ...over })!.reason).toMatch(/only the FLIGHT/u);
    expect(c.issue('operator', PING, { holdOverride: '  ' })!.reason).toBe(held);
    const id = c.issue('operator', PING, over)!.commandId;
    expect(c.attempts.at(-1)).toMatchObject({ commandId: id, outcome: 'sent', holdOverride: 'battery is low' }); expect(h.events.at(-1)![1].holdOverride).toBe('battery is low');
    expect(c.resend('operator', id)!.refused).toBe(held); expect(c.resend('operator', id, 'FLIGHT', 'again')!.refused).toBeNull();
    expect(c.issue('operator', PING)!.reason).toBe(held);
  });
  it('an override opens the hold only, and is not logged when there is no hold', () => {
    const { h, c } = rig(); c.issue('operator', PING, { holdOverride: 'x' }); expect(c.attempts[0].holdOverride).toBeUndefined();
    c.placeHold('operator', 'CYBER', 'y'); h.link.inContact = false;
    expect(c.issue('operator', PING, { holdOverride: 'x' })!.reason).toMatch(/^no contact/u); expect(c.attempts.at(-1)!.holdOverride).toBeUndefined();
  });
  it('stays in force and keeps the attempts across a restart; an older snapshot has neither', () => {
    const { c } = onHold(); c.issue('operator', PING);
    const again = rig({ saved: c.snapshot() }).c;
    expect(again.hold).toEqual(c.hold); expect(again.attempts).toEqual(c.attempts); expect(again.issue('operator', PING)!.reason).toBe(held);
    const old = rig({ saved: { records: [], sent: [], seq: 0 } }).c; expect(old.hold).toBeNull(); expect(old.attempts).toEqual([]);
  });
  it('can not be placed on a recording', () => { expect(rig({ link: { disabled: 'a recording' } }).c.placeHold('operator', 'CYBER', 'x')).toBe('a recording'); });
});

describe('the rule behind a refusal', () => {
  it('is named in the attempt', () => {
    const { h, c } = rig(); const rule = (m: ClientMessage, position: 'EPS' | 'FLIGHT' = 'FLIGHT') => { c.issue('operator', m, { position }); return c.attempts.at(-1)!.rule; };
    expect(rule({ type: 'command', name: 'SET_MODE', mode: 1 }, 'EPS')).toBe('authority'); expect(rule({ type: 'fault', fault: 1, active: true })).toBe('authority');
    expect(rule({ type: 'command', name: 'SET_MODE' })).toBe('arguments'); expect(rule(SAFE)).toBe('confirmation');
    h.link.inContact = false; expect(rule(PING)).toBe('target');
    c.placeHold('operator', 'CYBER', 'x'); expect(rule(PING)).toBe('hold');
    c.liftHold('operator', 'CYBER'); h.link.inContact = true; expect(rule(PING)).toBeUndefined();
  });
});
