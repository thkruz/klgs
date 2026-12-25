import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SequenceCounter, encode } from '@klgs/mission-klsat/codec';
import { Ground } from '../src/ground';
import { listSessionSummaries, writeCommandsCsv } from '../src/sessionData';
import { Replay } from '../src/replay';

const hello = JSON.parse(JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/protocol/hello-fixtures.json'), 'utf8')).find((f: { name: string }) => f.name === 'hello-sim-klsat-2').text);
delete hello.craft.radio; // no modeled radio link: every frame arrives
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const T = Date.UTC(2026, 11, 19, 6), OVERRIDES = 600;

function session(dir: string) {
  const seq = new SequenceCounter(), received: Uint8Array[] = [];
  const g = new Ground({ sessionsDir: dir, schedulesDir: join(__dirname, '..', 'schedules'), port: 0, hosts: [], liveSchedule: true, ootkVersion: 'test', now: () => T });
  g.flightConnected('sim', { send: (d: unknown) => { if (typeof d !== 'string') received.push(d as Uint8Array); }, close: () => undefined });
  g.flightText('sim', JSON.stringify(hello));
  const ch = { physical: null, simulated: 50, effective: 50, source: 2, policy: 1, quality: 0, sampleAgeMs: 0 };
  const beacon = () => g.flightBinary('sim', encode({ utcMs: T, playback: false, kind: 'housekeeping', seq: seq.next(1), mode: 1, missionElapsedS: 0, contact: 1, sun: 2, linkMode: 1, channels: Array(7).fill(ch), imageCount: 0, lastImageId: 0, commandsAccepted: 0, commandsRejected: 0 } as never));
  beacon();
  const answer = (commandId: number) => { for (const stage of [1, 2]) g.flightBinary('sim', encode({ utcMs: T, playback: false, kind: 'verification', seq: seq.next(9), commandId, stage, reason: 0, payload: { type: 'none' } })); };
  return { g, answer, beacon };
}

describe('instructor activity in the operator records', () => {
  it('pushes nothing of the operators out and changes none of their counters', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'klgs-instructor-')); dirs.push(dir);
    const { g, answer, beacon } = session(dir);
    // A session is resumed after a restart only when its schedule went up.
    expect(g.sendSchedule('sim')).toBe(true); beacon();
    const view = () => g.snapshot('operator', 0, 'FLIGHT').view!;
    const events = () => (g as unknown as { events: { kind: string; detail?: { commandId?: number } }[] }).events;
    const lost = () => { const { tm } = (g as unknown as { t: { sim: { tm: { sequenceGaps: number; packetsLost: number } } } }).t.sim; return [tm.sequenceGaps, tm.packetsLost]; };
    const commandLog = () => view().sys.events.filter((e) => e.kind === 'CMD');
    const ping = () => { expect(g.handleMessage('operator', { type: 'command', name: 'PING' }, 'FLIGHT')).toBeNull(); const id = view().commandAudit[0].commandId; answer(id); return id; };
    const first = ping();
    const summary = async () => { const [s] = await listSessionSummaries(dir, g.missionId); return { packets: s.packets, bytes: s.bytes, source: s.source }; };
    const counters = () => ({ interfaces: g.snapshot('operator', 0, 'FLIGHT').interfaces, packets: g.packetStore.list('sim'), gaps: lost() });
    await vi.waitFor(async () => expect((await summary()).packets).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 300));
    const before = counters(), logged = await summary(), commands = view().commands, audit = view().commandAudit, timeline = view().timeline, log = commandLog();
    const own = events().filter((e) => e.detail?.commandId === first);
    expect(own.map((e) => e.kind)).toEqual(['command_sent', 'verification', 'verification']);

    for (let i = 0; i < OVERRIDES; i++) expect(g.handleMessage('instructor', { type: 'override', channel: 0, value: 12, durationS: 60 })).toBeNull();
    const ids = g.snapshot('instructor', 0, 'FLIGHT').instructor!.commands.map((c) => c.commandId);
    // The answers come late, when most of these commands left the log.
    for (let id = first + 1; id <= ids[0]; id++) answer(id);
    await new Promise((r) => setTimeout(r, 300));

    expect(view().commands).toEqual(commands);
    expect(view().commandAudit).toEqual(audit);
    expect(view().timeline).toEqual(timeline);
    expect(commandLog()).toEqual(log);
    expect(events()).toEqual(expect.arrayContaining(own));
    expect(events().length).toBeLessThanOrEqual(1000);
    expect(counters()).toEqual(before);
    expect(await summary()).toEqual(logged);
    expect(g.snapshot('operator', 0, 'CYBER').security!.filter((e) => e.kind === 'unknown_command')).toEqual([]);
    const instructor = g.snapshot('instructor', 0, 'FLIGHT').instructor!;
    expect(instructor.commands.filter((c) => c.channel === 'instructor')).toHaveLength(60);
    expect(instructor.commands[0]).toMatchObject({ name: 'SET_OVERRIDE', stage: 'completed' });
    expect(instructor.events.length).toBe(80);
    // Also the answers to commands that left the log have their names for the instructor.
    const told = g.snapshot('instructor', 0, 'FLIGHT').view!.sys.events.filter((e) => e.kind === 'CMD').map((e) => e.text);
    expect(told.filter((t) => t.startsWith('Command '))).toEqual([]);
    expect(told.filter((t) => t.startsWith('SET_OVERRIDE ')).length).toBeGreaterThan(0);

    // The operators' next answer counts no loss for the answers that were not theirs.
    ping();
    expect(lost()).toEqual(before.gaps);
    const interfaces = g.snapshot('operator', 0, 'FLIGHT').interfaces;
    expect(JSON.stringify(interfaces)).not.toBe(JSON.stringify(before.interfaces));

    const again = session(dir);
    expect(again.g.resumed).toBe(true);
    expect((again.g as unknown as { events: unknown[] }).events).toEqual(expect.arrayContaining(JSON.parse(JSON.stringify(own))));
    expect(again.g.snapshot('operator', 0, 'FLIGHT').view!.commandAudit.map((a) => a.commandId)).toContain(first);
  }, 60_000);
});

describe('a recorded answer to the instructor', () => {
  it('counts in no replayed counter', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'klgs-instructor-')); dirs.push(dir);
    const { g, answer } = session(dir);
    const say = (role: 'operator' | 'instructor', m: Parameters<Ground['handleMessage']>[1]) => { expect(g.handleMessage(role, m, 'FLIGHT')).toBeNull(); return g.snapshot('instructor', 0, 'FLIGHT').instructor!.commands[0].commandId; };
    answer(say('operator', { type: 'command', name: 'PING' }));
    answer(say('instructor', { type: 'override', channel: 0, value: 12, durationS: 60 }));
    answer(say('operator', { type: 'command', name: 'PING' }));
    const replay = new Replay(g, dir, g.missionId);
    expect(await replay.openSession(g.missionId)).toBeNull();
    const status = replay.current()!;
    // One housekeeping packet and two answers for each PING.
    expect(status.packets).toBe(5);
    replay.seek(status.endMs); await replay.settled();
    expect(replay.current()!.fed).toBe(5);
    const { tm } = (g as unknown as { t: { replay: { tm: { sequenceGaps: number } } } }).t.replay;
    expect(tm.sequenceGaps).toBe(0);
    expect(g.packetStore.list('replay').find((p) => p.apid === 9)!.count).toBe(4);
    replay.close();
  });
});

describe('instructor commands', () => {
  it('are in no console of a trainee, no replay marker and no download', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'klgs-instructor-')); dirs.push(dir);
    const { g, answer } = session(dir);
    const say = (role: 'operator' | 'instructor', m: Parameters<Ground['handleMessage']>[1]) => { const why = g.handleMessage(role, m, 'FLIGHT'); answer(g.snapshot('instructor', 0, 'FLIGHT').instructor!.commands[0].commandId); return why; };
    expect(say('operator', { type: 'command', name: 'PING' })).toBeNull();
    expect(say('instructor', { type: 'override', channel: 0, value: 12, durationS: 60 })).toBeNull();
    expect(say('instructor', { type: 'clear_override', channel: 0 })).toBeNull();
    expect(say('instructor', { type: 'command', name: 'SET_GPS', gpsReceiver: true, gpsReal: false } as never)).toBeNull();
    // A trainee's own try must not say what the instructor can do.
    expect(g.handleMessage('operator', { type: 'override', channel: 0, value: 12, durationS: 60 }, 'FLIGHT')).not.toBeNull();
    // An ordinary command of the instructor stays in the lists, and says whose it is.
    expect(say('instructor', { type: 'command', name: 'LIST_IMAGES' })).toBeNull();
    const listed = g.snapshot('operator', 0, 'FLIGHT').view!.sys.events.filter((e) => e.by === 'instructor').map((e) => e.text);
    expect(listed).toEqual(['LIST_IMAGES completed', 'LIST_IMAGES accepted', 'LIST_IMAGES sent']);
    const secret = /SET_OVERRIDE|CLEAR_OVERRIDE|SET_GPS|SET_FAULT/;
    const view = (role: 'operator' | 'instructor') => g.snapshot(role, 0, 'FLIGHT').view!;
    for (const part of [view('operator').timeline, view('operator').sys.events]) {
      expect(JSON.stringify(part)).toContain('PING');
      expect(JSON.stringify(part)).not.toMatch(secret);
    }
    for (const part of [view('instructor').timeline, view('instructor').sys.events]) expect(JSON.stringify(part)).toMatch(/CLEAR_OVERRIDE/);

    let csv = '';
    await vi.waitFor(async () => { csv = ''; await writeCommandsCsv(dir, g.missionId, (c) => { csv += c; }); expect(csv).toContain('completed,PING'); });
    await new Promise((r) => setTimeout(r, 300));
    csv = ''; await writeCommandsCsv(dir, g.missionId, (c) => { csv += c; });
    expect(csv).not.toMatch(secret);
    expect(csv.trim().split('\n').slice(1).map((l) => l.split(',')[3]).filter((n) => n !== 'LIST_IMAGES')).toEqual(['PING', 'PING', 'PING']);

    const replay = new Replay(g, dir, g.missionId);
    expect(await replay.openSession(g.missionId)).toBeNull();
    expect(replay.current()!.markers.filter((m) => m.kind === 'command').map((m) => [m.text, m.by])).toEqual([['PING sent', undefined], ['LIST_IMAGES sent', 'instructor']]);
    replay.close();
  });
});
