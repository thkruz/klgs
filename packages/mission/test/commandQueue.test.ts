import { describe, expect, it } from 'vitest';
import { CommandQueue, MAX_EXPIRY_S, QUEUE_SIZE } from '../src/commandQueue';
import type { QueueEvent, QueueSnapshot } from '../src/commandQueue';
import { Commanding } from '../src/commanding';
import type { CommandHeader, CommandLink, CommandSet, CommandingSnapshot } from '../src/commanding';
import { queueReport } from '../src/security';
import { NO_RESPONSE_MS } from '../src/systems/timeline';
import type { ClientMessage, CommandMessage, ConsolePosition, Role } from '../src/api';

interface TestCommand extends CommandHeader { op: number }
const OPS: Record<string, number> = { PING: 1, SET_MODE: 2, GET_IMAGE: 3, CAPTURE: 4 };
const GPS = 9;

/** A made-up mission: SET_MODE mode 0 needs a confirmation and passes a hold, SET_GPS belongs to the instructor, EPS may only send PING. */
const set: CommandSet<TestCommand> = {
  read(m: ClientMessage) {
    if (m.type !== 'command' || !(m.name in OPS || m.name === 'SET_GPS')) return null;
    const op = OPS[m.name] ?? GPS;
    const args: Record<string, number> = m.name === 'GET_IMAGE' ? { imageId: m.imageId ?? -1 } : m.name === 'SET_MODE' ? { mode: m.mode ?? -1 } : {};
    return {
      opcode: op, name: m.name, args, badArguments: args.imageId === -1 || args.mode === -1, unconfirmed: m.mode === 0 && m.confirmed !== true,
      authority: (_role, position) => (position === 'WALL' ? 'the wall display is read-only' : position === 'EPS' && m.name !== 'PING' ? 'not at EPS' : null), packet: (h) => ({ ...h, op }),
    };
  },
  resendAuthority: () => null,
  neverHeld: (op, args) => op === 2 && args.mode === 0,
  encode: (c) => Uint8Array.of(c.op),
  instructorOps: new Set([GPS]), sequenceCounts: 1000,
};
const PING: CommandMessage = { type: 'command', name: 'PING' };
const CAPTURE: CommandMessage = { type: 'command', name: 'CAPTURE' };
const NOMINAL: CommandMessage = { type: 'command', name: 'SET_MODE', mode: 1 };
const SAFE: CommandMessage = { type: 'command', name: 'SET_MODE', mode: 0, confirmed: true };

interface Saved { commanding: CommandingSnapshot<TestCommand>; queue: QueueSnapshot }
function rig(o: { contact?: boolean; saved?: Saved; t?: number } = {}) {
  const h = {
    t: o.t ?? 1000, wall: 0, id: o.saved ? 80 : 50, fresh: true, progress: null as number | null, sent: [] as TestCommand[], events: [] as QueueEvent[], onSend: () => {},
    link: { disabled: null, connected: true, linkMode: 'MISSION', inContact: o.contact ?? true } as CommandLink,
  };
  const c = new Commanding<TestCommand>('sim', set, { now: () => h.t, nextId: () => h.id++, link: () => h.link, send: (_bytes, cmd) => { h.sent.push(cmd); h.onSend(); }, event: () => {} }, o.saved?.commanding);
  const q = new CommandQueue<TestCommand>(set, c, { now: () => h.t + h.wall, clock: () => h.t, link: () => h.link, fresh: () => h.fresh, progressAt: () => h.progress, event: (e) => { h.events.push(e); } }, o.saved?.queue);
  const add = (command: CommandMessage, expiresInS?: number, position: ConsolePosition = 'FLIGHT', role: Role = 'operator') => q.act(role, position, { type: 'command_queue', action: 'add', command, expiresInS });
  const act = (action: 'resume' | 'skip' | 'clear' | 'pause', position: ConsolePosition = 'FLIGHT') => q.act('operator', position, { type: 'command_queue', action });
  const answer = (stage: string, reason: string | null = null, commandId = h.sent.at(-1)!.commandId) => { c.verify({ commandId, stage, reason, duplicate: reason === 'DUPLICATE', payloadText: null }); };
  return {
    h, c, q, add, act, answer,
    remove: (id: number, position: ConsolePosition = 'FLIGHT') => q.act('operator', position, { type: 'command_queue', action: 'remove', id }),
    move: (id: number, to: number, position: ConsolePosition = 'FLIGHT') => q.act('operator', position, { type: 'command_queue', action: 'move', id, to }),
    ops: () => h.sent.map((s) => s.op), names: () => q.view().entries.map((e) => e.name), actions: () => h.events.map((e) => e.action),
    saved: (): Saved => JSON.parse(JSON.stringify({ commanding: c.snapshot(), queue: q.snapshot() })),
  };
}

describe('queueing a command', () => {
  it('takes it out of contact and shows who queued it', () => {
    const { h, q, add } = rig({ contact: false });
    expect(add(PING, 60, 'COMMS')).toBeNull(); q.tick();
    expect(h.sent).toEqual([]);
    expect(q.view()).toEqual({
      entries: [{ id: 1, name: 'PING', args: {}, role: 'operator', position: 'COMMS', queuedAtMs: 1000, expiresAtMs: 61_000, state: 'queued', commandId: null, sentAtMs: null, reason: null }],
      max: QUEUE_SIZE, paused: null, waitingFor: 'no contact (ground refused, MISSION link mode)',
    });
    expect(h.events).toEqual([expect.objectContaining({ action: 'add', role: 'operator', position: 'COMMS', id: 1, name: 'PING', args: {} })]);
  });
  it('takes it while the spacecraft is not connected', () => {
    const { h, add } = rig(); h.link.connected = false;
    expect(add(PING)).toBeNull();
  });
  it('checks authority, arguments, confirmation, hold and target, in the order of a direct command', () => {
    const { h, c, q, add } = rig();
    expect(add({ type: 'command', name: 'SET_MODE' }, undefined, 'EPS')).toBe('not at EPS');
    expect(add({ type: 'command', name: 'SET_MODE' })).toBe('bad arguments');
    c.placeHold('operator', 'CYBER', 'check');
    expect(add({ ...SAFE, confirmed: undefined })).toBe('hazardous command needs the typed confirmation');
    h.link.disabled = 'receive-only';
    expect(add(PING)).toBe('commands are on hold (CYBER: check)');
    expect(add(SAFE)).toBe('receive-only');
    expect(h.events.map((e) => e.rule)).toEqual(['authority', 'arguments', 'confirmation', 'hold', 'target']);
    expect(q.view().entries).toEqual([]);
  });
  it('refuses an expiry that makes no sense', () => {
    const { add } = rig();
    for (const s of [0, -1, NaN, Infinity, MAX_EXPIRY_S + 1, '60' as never, null as never]) expect(add(PING, s)).toBe('bad arguments');
    expect(add(PING, MAX_EXPIRY_S)).toBeNull();
  });
  it('refuses the commands of the instructor from everybody, and does not name them', () => {
    const { h, q, add } = rig(); const gps: CommandMessage = { type: 'command', name: 'SET_GPS', gpsReal: true, gpsReceiver: true };
    expect(add(gps)).toBe('instructor commands cannot be queued'); expect(add(gps, undefined, 'FLIGHT', 'instructor')).toBe('instructor commands cannot be queued');
    expect(q.view().entries).toEqual([]); expect(JSON.stringify(h.events)).not.toMatch(/SET_GPS/u);
  });
  it('refuses what is no command', () => {
    const { q, add } = rig();
    expect(add({ type: 'poll' } as never)).toBe('not a command'); expect(add(undefined as never)).toBe('not a command'); expect(add('PING' as never)).toBe('not a command');
    expect(q.act('operator', 'FLIGHT', { type: 'command_queue', action: 'explode' } as never)).toBe('bad arguments');
  });
  it('has a maximum length', () => {
    const { q, add } = rig({ contact: false });
    for (let i = 0; i < QUEUE_SIZE; i++) expect(add(PING)).toBeNull();
    expect(add(PING)).toBe(`the queue is full (${QUEUE_SIZE} commands)`); expect(q.view().entries).toHaveLength(QUEUE_SIZE);
  });
  it('does not keep an override of a hold', () => {
    const { q, add } = rig(); add({ ...PING, holdOverride: 'now' });
    expect(q.snapshot().entries[0].message).toEqual(PING);
  });
});

describe('sending from the queue', () => {
  it('sends in order when contact starts, the next one after the answer to the last', () => {
    const { h, q, add, answer, ops, actions } = rig({ contact: false });
    add(PING); add(NOMINAL); add(CAPTURE); q.tick(); expect(ops()).toEqual([]);
    h.link.inContact = true; q.tick(); q.tick(); expect(ops()).toEqual([1]);
    expect(q.view()).toMatchObject({ waitingFor: 'waiting for the answer to PING', entries: [{ state: 'sent', commandId: 50, sentAtMs: 1000 }, { state: 'queued' }, { state: 'queued' }] });
    answer('accepted'); q.tick(); expect(ops()).toEqual([1]);
    answer('completed'); q.tick(); expect(ops()).toEqual([1, 2]);
    answer('completed'); q.tick(); answer('completed'); q.tick();
    expect(ops()).toEqual([1, 2, 4]); expect(q.view()).toMatchObject({ entries: [], paused: null, waitingFor: null });
    expect(actions()).toEqual(['add', 'add', 'add', 'send', 'done', 'send', 'done', 'send', 'done']);
  });
  it('sends in the name of the console that queued it', () => {
    const { c, q, add } = rig(); add(PING, undefined, 'COMMS'); q.tick();
    expect(c.attempts).toEqual([expect.objectContaining({ name: 'PING', position: 'COMMS', role: 'operator', outcome: 'sent' })]);
  });
  it('waits for a fresh state on the present connection', () => {
    const { h, q, add } = rig(); h.fresh = false; add(PING); q.tick();
    expect(h.sent).toEqual([]); expect(q.view().waitingFor).toMatch(/^no fresh state/u);
    h.fresh = true; q.tick(); expect(h.sent).toHaveLength(1);
  });
  it('waits for a fresh state also when the link mode needs no contact', () => {
    const { h, q, add } = rig({ contact: false }); h.link.linkMode = 'ENGINEERING'; h.fresh = false; add(PING); q.tick(); expect(h.sent).toEqual([]);
    h.fresh = true; q.tick(); expect(h.sent).toHaveLength(1);
  });
  it('sends SAFE at the head during a hold, and the next one waits', () => {
    const { c, q, add, answer, ops } = rig(); add(SAFE); add(PING); c.placeHold('operator', 'CYBER', 'check');
    q.tick(); q.tick(); expect(ops()).toEqual([OPS.SET_MODE]);
    answer('completed'); q.tick(); q.tick(); expect(ops()).toEqual([OPS.SET_MODE]);
    expect(q.view()).toMatchObject({ paused: null, waitingFor: 'commands are on hold (CYBER: check)' });
  });
  it('keeps SAFE in its place behind a command that is on hold', () => {
    const { c, q, add, names, ops } = rig(); add(PING); add(SAFE); c.placeHold('operator', 'CYBER', 'check'); q.tick();
    expect(ops()).toEqual([]); expect(q.view().waitingFor).toBe('commands are on hold (CYBER: check)'); expect(names()).toEqual(['PING', 'SET_MODE']);
    c.liftHold('operator', 'CYBER'); q.tick(); expect(ops()).toEqual([OPS.PING]);
  });
  it('a hold stops the whole queue, and it goes on when the hold is lifted', () => {
    const { h, c, q, add } = rig(); add(PING); add(SAFE);
    c.placeHold('operator', 'CYBER', 'check'); q.tick();
    expect(h.sent).toEqual([]); expect(q.view()).toMatchObject({ paused: null, waitingFor: 'commands are on hold (CYBER: check)' });
    c.liftHold('operator', 'CYBER'); q.tick(); expect(h.sent).toHaveLength(1);
  });
  it('checks again when it sends', () => {
    const { c, q, add } = rig(); add(CAPTURE);
    // the authority of the console that queued it changed since
    const saved = { commanding: c.snapshot(), queue: q.snapshot() }; saved.queue.entries[0].position = 'EPS';
    const b = rig({ saved }); b.q.tick();
    expect(b.h.sent).toEqual([]); expect(b.q.view()).toMatchObject({ paused: { reason: 'CAPTURE was refused: not at EPS', role: null }, entries: [{ state: 'refused' }] });
  });
  it('is already marked as sent while the bytes go out', () => {
    const { h, q, add } = rig(); let state = '';
    h.onSend = () => { state = q.snapshot().entries[0].state; };
    add(PING); q.tick(); expect(state).toBe('sent');
  });
});

describe('a command that fails', () => {
  it('a rejection pauses the queue and says why', () => {
    const { h, q, add, answer } = rig(); add(CAPTURE); add(PING); q.tick(); answer('rejected', 'WRONG_MODE'); q.tick(); q.tick();
    expect(h.sent).toHaveLength(1);
    expect(q.view()).toMatchObject({ paused: { reason: 'CAPTURE was rejected (WRONG_MODE)', role: null, position: null }, entries: [{ state: 'rejected' }, { state: 'queued' }] });
    expect(h.events.at(-1)).toMatchObject({ action: 'pause', auto: true, name: 'CAPTURE', commandId: 50, reason: 'CAPTURE was rejected (WRONG_MODE)' });
  });
  it('waits 20 s also when the clock of the computer is set meanwhile', () => {
    for (const jump of [3_600_000, -3_600_000]) {
      const { h, q, add } = rig(); add(CAPTURE); q.tick(); h.wall = jump;
      h.t += NO_RESPONSE_MS; q.tick(); expect(q.view().paused).toBeNull();
      h.t += 1; q.tick(); expect(q.view().paused).toMatchObject({ reason: 'CAPTURE got no answer in 20 s', atMs: h.t + jump });
    }
  });
  it('no answer pauses the queue, and nothing goes out again by itself', () => {
    const { h, q, add } = rig(); add(CAPTURE); add(PING); q.tick();
    h.t += NO_RESPONSE_MS; q.tick(); expect(q.view().paused).toBeNull();
    h.t += 1; q.tick(); expect(q.view()).toMatchObject({ paused: { reason: 'CAPTURE got no answer in 20 s' }, entries: [{ state: 'unanswered' }, {}] });
    h.t += 1e6; q.tick(); expect(h.sent).toHaveLength(1);
  });
  it('an accepted command and one that still delivers get more time', () => {
    const { h, q, add, answer } = rig(); add(CAPTURE); q.tick();
    h.t += 15_000; answer('accepted'); h.t += 15_000; q.tick(); expect(q.view().paused).toBeNull();
    h.progress = h.t; h.t += 15_000; q.tick(); expect(q.view().paused).toBeNull();
    h.t += 5001; q.tick(); expect(q.view().paused!.reason).toBe('CAPTURE got no final answer in 20 s');
  });
  it('resume sends an unanswered command again under the same number, so the spacecraft can see a duplicate', () => {
    const { h, q, add, act, answer } = rig(); add(CAPTURE); add(PING); q.tick(); h.t += 20_001; q.tick();
    expect(act('resume')).toBeNull(); q.tick(); expect(h.sent.map((s) => s.commandId)).toEqual([50, 50]);
    answer('completed', 'DUPLICATE'); q.tick(); expect(h.sent.map((s) => [s.op, s.commandId])).toEqual([[4, 50], [4, 50], [1, 51]]);
  });
  it('resume sends a rejected command as a new one', () => {
    const { h, q, add, act, answer } = rig(); add(CAPTURE); q.tick(); answer('rejected'); q.tick(); act('resume'); q.tick();
    expect(h.sent.map((s) => s.commandId)).toEqual([50, 51]); answer('completed'); q.tick(); expect(q.view().entries).toEqual([]);
  });
  it('skip goes on with the next command', () => {
    const { h, q, add, act, answer, ops } = rig(); add(CAPTURE); add(PING); expect(act('skip')).toMatch(/nothing to skip/u);
    q.tick(); expect(act('skip')).toMatch(/nothing to skip/u);
    answer('rejected'); q.tick(); expect(act('skip')).toBeNull(); q.tick(); expect(ops()).toEqual([4, 1]); expect(h.events.at(-2)).toMatchObject({ action: 'skip', name: 'CAPTURE', position: 'FLIGHT' });
  });
  it('clear drops everything and ends the pause the queue made', () => {
    const { q, add, act, answer } = rig(); add(CAPTURE); add(PING); q.tick(); answer('rejected'); q.tick();
    expect(act('clear')).toBeNull(); expect(q.view()).toMatchObject({ entries: [], paused: null }); expect(act('clear')).toBe('there is nothing to clear');
  });
  it('clear keeps a command that waits for its answer', () => {
    const { q, add, act, names } = rig(); add(CAPTURE); add(PING); q.tick(); expect(act('clear')).toBeNull(); expect(names()).toEqual(['CAPTURE']);
  });
  it('a late answer takes the command out and leaves the decision to go on to the operator', () => {
    const { h, q, add, act, answer, ops } = rig(); add(CAPTURE); add(PING); q.tick(); h.t += 20_001; q.tick(); answer('completed'); q.tick();
    expect(q.view()).toMatchObject({ paused: { reason: 'CAPTURE was answered late' }, entries: [{ name: 'PING' }] }); expect(ops()).toEqual([4]);
    act('resume'); q.tick(); expect(ops()).toEqual([4, 1]);
  });
  it('an answer that came just before resume counts', () => {
    const { h, q, add, act, answer, ops } = rig(); add(CAPTURE); q.tick(); h.t += 20_001; q.tick(); answer('completed'); act('resume'); q.tick();
    expect(ops()).toEqual([4]); expect(q.view().entries).toEqual([]);
  });
});

describe('changing the queue', () => {
  it('an operator pauses and resumes it, and the pause survives a skip', () => {
    const { h, q, add, act, answer } = rig(); add(CAPTURE); add(PING);
    expect(act('resume')).toBe('the queue is not paused');
    expect(q.act('operator', 'COMMS', { type: 'command_queue', action: 'pause', reason: ' wait for the dish ' })).toBeNull(); expect(act('pause')).toBe('the queue is paused already');
    q.tick(); expect(h.sent).toEqual([]); expect(q.view().paused).toMatchObject({ reason: 'wait for the dish', role: 'operator', position: 'COMMS' });
    act('resume'); q.tick(); act('pause'); answer('rejected'); q.tick(); act('skip'); q.tick();
    expect(h.sent).toHaveLength(1); expect(q.view().paused).toMatchObject({ role: 'operator' });
  });
  it('moves and removes a waiting command', () => {
    const { h, add, move, remove, names } = rig({ contact: false }); add(PING); add(CAPTURE); add(NOMINAL);
    expect(move(3, 0)).toBeNull(); expect(names()).toEqual(['SET_MODE', 'PING', 'CAPTURE']);
    expect(move(3, 2)).toBeNull(); expect(names()).toEqual(['PING', 'CAPTURE', 'SET_MODE']);
    expect(remove(2)).toBeNull(); expect(names()).toEqual(['PING', 'SET_MODE']);
    expect(h.events.slice(3)).toEqual([expect.objectContaining({ action: 'move', id: 3, from: 2, to: 0 }), expect.objectContaining({ action: 'move', from: 0, to: 2 }), expect.objectContaining({ action: 'remove', name: 'CAPTURE', position: 'FLIGHT' })]);
    for (const to of [-1, 2, 0.5, NaN, '0' as never]) expect(move(1, to)).toBe('bad arguments');
    expect(move(99, 0)).toBe('no such command in the queue'); expect(remove(99)).toBe('no such command in the queue');
  });
  it('leaves a command that is out or has failed in its place', () => {
    const { q, add, move, remove, answer } = rig(); add(CAPTURE); add(PING); q.tick();
    expect(remove(1)).toBe('CAPTURE is waiting for its answer'); expect(move(1, 1)).toBe('CAPTURE is waiting for its answer'); expect(move(2, 0)).toBe('CAPTURE is waiting for its answer');
    answer('rejected'); q.tick(); expect(remove(1)).toBe('CAPTURE failed: resume, skip or clear the queue');
  });
  it('needs the authority over every command it changes', () => {
    const { h, q, add, act, move, remove, answer } = rig({ contact: false }); add(CAPTURE); add(PING);
    expect(remove(1, 'EPS')).toBe('not at EPS'); expect(move(2, 0, 'EPS')).toBe('not at EPS'); expect(act('clear', 'EPS')).toBe('not at EPS'); expect(remove(2, 'EPS')).toBeNull();
    expect(act('pause', 'ANALYSIS')).toMatch(/may not pause/u); expect(act('pause', 'WALL')).toMatch(/may not pause/u);
    h.link.inContact = true; q.tick(); answer('rejected'); q.tick();
    expect(act('resume', 'EPS')).toBe('not at EPS'); expect(act('skip', 'EPS')).toBe('not at EPS'); expect(act('resume', 'CYBER')).toMatch(/may not resume/u);
    const refused = h.events.filter((e) => e.refused); expect(refused).toHaveLength(8); expect(refused.every((e) => e.rule === 'authority')).toBe(true);
  });
});

describe('expiry', () => {
  it('drops a command that did not go out in time and says so', () => {
    const { h, q, add, names } = rig({ contact: false }); add(PING); add(CAPTURE, 10); h.t += 9999; q.tick(); expect(names()).toHaveLength(2);
    h.t += 1; q.tick(); expect(names()).toEqual(['PING']);
    expect(h.events.at(-1)).toMatchObject({ action: 'expire', auto: true, name: 'CAPTURE', position: 'FLIGHT', reason: 'not sent before 1970-01-01T00:00:11.000Z' });
  });
  it('drops it also while the queue is paused, and never sends it when contact starts at that moment', () => {
    const { h, q, add, act, names } = rig(); act('pause'); add(PING, 10); h.t += 10_000; q.tick(); expect(names()).toEqual([]);
    act('resume'); add(PING, 10); h.t += 10_000; q.tick(); expect(h.sent).toEqual([]);
  });
  it('leaves a command that is out or has failed', () => {
    const { h, q, add, names } = rig(); add(PING, 10); q.tick(); h.t += 15_000; q.tick(); expect(names()).toEqual(['PING']);
    h.t += 15_000; q.tick(); q.tick(); expect(q.view()).toMatchObject({ paused: { role: null }, entries: [{ state: 'unanswered' }] });
  });
});

describe('a queue of an earlier server', () => {
  it('goes on with the commands that wait', () => {
    const a = rig({ contact: false }); a.add(PING); a.add(CAPTURE, 100);
    const b = rig({ saved: a.saved() }); expect(b.q.view()).toMatchObject({ entries: a.q.view().entries, paused: null });
    b.q.tick(); expect(b.ops()).toEqual([1]); b.add(PING); expect(b.q.view().entries.at(-1)!.id).toBe(3);
  });
  it('is paused when a command was waiting for its answer, and logs that once', () => {
    const a = rig(); a.add(CAPTURE); a.add(PING); a.q.tick();
    const b = rig({ saved: a.saved(), t: 5000 }); expect(b.h.events).toEqual([]); b.q.tick(); b.q.tick();
    expect(b.h.sent).toEqual([]); expect(b.q.view()).toMatchObject({ paused: { atMs: 5000, role: null, reason: 'CAPTURE was waiting for its answer when the server stopped' }, entries: [{ state: 'unanswered', commandId: 50 }, { state: 'queued' }] });
    expect(b.actions()).toEqual(['pause']);
    b.act('resume'); b.q.tick(); expect(b.h.sent.map((s) => s.commandId)).toEqual([50]);
  });
  it('finds the number of a command that went out just before the server stopped', () => {
    const a = rig(); const saves: Saved[] = []; a.h.onSend = () => { saves.push(a.saved()); };
    a.add(CAPTURE); a.q.tick(); expect(saves[0].queue.entries[0]).toMatchObject({ state: 'sent', commandId: null });
    const b = rig({ saved: { queue: saves[0].queue, commanding: a.saved().commanding } }); expect(b.q.view().entries[0].commandId).toBe(50);
  });
  it('keeps a pause', () => {
    const a = rig(); a.add(PING); a.act('pause'); const b = rig({ saved: a.saved() }); b.q.tick();
    expect(b.h.sent).toEqual([]); expect(b.q.view().paused).toMatchObject({ role: 'operator', position: 'FLIGHT' });
  });
});

describe('what a queue action means for security', () => {
  it('only a missing authority counts, and an instructor command is not named', () => {
    const { h, add } = rig(); add(CAPTURE, undefined, 'EPS'); add({ type: 'command', name: 'SET_GPS' }); add({ type: 'command', name: 'SET_MODE' }); add(PING);
    expect(h.events.map((e) => queueReport(e, 'sim')?.text ?? null)).toEqual(['Tried the queue action add on CAPTURE without the authority', 'Tried the queue action add on an instructor command without the authority', null, null]);
    expect(queueReport(h.events[0], 'sim')).toMatchObject({ kind: 'authority_refused', source: 'operator at EPS' });
  });
});
