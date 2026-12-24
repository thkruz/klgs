import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SequenceCounter, encode } from '@klgs/mission-klsat/codec';
import { Ground } from '../src/ground';
import { listSessionSummaries } from '../src/sessionData';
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
    const ping = () => { expect(g.handleMessage('operator', { type: 'command', name: 'PING' }, 'FLIGHT')).toBeNull(); const id = view().commandAudit[0].commandId; answer(id); return id; };
    const first = ping();
    const summary = async () => { const [s] = await listSessionSummaries(dir, g.missionId); return { packets: s.packets, bytes: s.bytes, source: s.source }; };
    const counters = () => ({ interfaces: g.snapshot('operator', 0, 'FLIGHT').interfaces, packets: g.packetStore.list('sim'), gaps: view().linkGaps });
    await vi.waitFor(async () => expect((await summary()).packets).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 300));
    const before = counters(), logged = await summary(), commands = view().commands, audit = view().commandAudit;
    const own = events().filter((e) => e.detail?.commandId === first);
    expect(own.map((e) => e.kind)).toEqual(['command_sent', 'verification', 'verification']);

    for (let i = 0; i < OVERRIDES; i++) expect(g.handleMessage('instructor', { type: 'override', channel: 0, value: 12, durationS: 60 })).toBeNull();
    const ids = g.snapshot('instructor', 0, 'FLIGHT').instructor!.commands.map((c) => c.commandId);
    // The answers come late, when most of these commands left the log.
    for (let id = first + 1; id <= ids[0]; id++) answer(id);
    await new Promise((r) => setTimeout(r, 300));

    expect(view().commands).toEqual(commands);
    expect(view().commandAudit).toEqual(audit);
    expect(events()).toEqual(expect.arrayContaining(own));
    expect(events().length).toBeLessThanOrEqual(1000);
    expect(counters()).toEqual(before);
    expect(await summary()).toEqual(logged);
    expect(g.snapshot('operator', 0, 'CYBER').security!.filter((e) => e.kind === 'unknown_command')).toEqual([]);
    const instructor = g.snapshot('instructor', 0, 'FLIGHT').instructor!;
    expect(instructor.commands.filter((c) => c.channel === 'instructor')).toHaveLength(60);
    expect(instructor.commands[0]).toMatchObject({ name: 'SET_OVERRIDE', stage: 'completed' });
    expect(instructor.events.length).toBe(80);

    // The operators' next answer counts no loss for the answers that were not theirs.
    ping();
    expect(view().linkGaps).toEqual(before.gaps);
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
    const view = (g as unknown as { buildView(id: string): { linkGaps: unknown[] } }).buildView('replay');
    expect(view.linkGaps).toEqual([]);
    expect(g.packetStore.list('replay').find((p) => p.apid === 9)!.count).toBe(4);
    replay.close();
  });
});
