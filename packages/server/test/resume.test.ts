import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { startServer } from '../src/app';
import type { RunningServer } from '../src/app';
import type { ClientMessage, Snapshot } from '@klgs/mission/api';
import { planResume, adoptRun } from '../src/resume';
import { RUN_FILE, readRunFile, windowEndMs, windowOpen, writeRunFile } from '../src/runFile';
import type { RunFile } from '../src/runFile';
import { FakeFlight } from './fakeFlight';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const root = join(tmpdir(), 'klgs-resume', `unit-${process.pid}`);
const servers: RunningServer[] = [];
const sockets: WebSocket[] = [];
const flights: FakeFlight[] = [];
let n = 0;
const fresh = () => { const d = join(root, `s${n++}`); mkdirSync(d, { recursive: true }); return d; };
const start = async (dir: string, o: { newSession?: boolean; resumeSession?: string } = {}) => {
  const s = await startServer({ port: 0, devToken: 'dev', sessionsDir: dir, frameStaleMs: 600, autoListMinMs: 300, broadcastMs: 100, quiet: true, ...o });
  servers.push(s); return s;
};
const stop = async (s: RunningServer) => { await s.close(); servers.splice(servers.indexOf(s), 1); };
const state = async (s: RunningServer, role: 'operator' | 'instructor' = 'operator'): Promise<Snapshot> =>
  (await (await fetch(`http://127.0.0.1:${s.port}/api/state?role=${role}`)).json()) as Snapshot;
async function waitFor<T>(fn: () => Promise<T | false | undefined> | T | false | undefined, what: string, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timeout waiting for ${what}`); await sleep(40); }
}
function instructor(s: RunningServer) {
  const ws = new WebSocket(`ws://127.0.0.1:${s.port}/console?role=instructor`); sockets.push(ws);
  return { send: (m: ClientMessage) => ws.send(JSON.stringify(m)), opened: new Promise<void>((ok) => ws.once('open', () => ok())) };
}
async function connectSim(s: RunningServer): Promise<FakeFlight> {
  const f = new FakeFlight({ port: s.port, token: 'dev', target: 'sim' }); flights.push(f);
  await f.connect(); f.hello();
  await waitFor(() => f.messages.find((m) => m.type === 'paired'), 'paired');
  return f;
}
/** run a first server to the point where a schedule is sent and acked */
async function runFirst(dir: string) {
  const s = await start(dir);
  const f = await connectSim(s);
  const i = instructor(s); await i.opened;
  i.send({ type: 'schedule_send' });
  const sched = await waitFor(() => f.messages.find((m) => m.type === 'schedule'), 'schedule');
  f.ws.send(JSON.stringify({ type: 'schedule_ack', missionId: sched.missionId }));
  await waitFor(async () => (await state(s, 'instructor')).instructor!.scheduleAck?.ackAtMs, 'ack');
  return { s, f, sched };
}
const lines = (file: string) => readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

beforeAll(() => { mkdirSync(root, { recursive: true }); });
afterAll(async () => {
  for (const f of flights) try { f.close(); } catch { /* ignore */ }
  for (const w of sockets) try { w.close(); } catch { /* ignore */ }
  for (const s of [...servers]) await s.close();
  await sleep(200);
  rmSync(root, { recursive: true, force: true });
});

describe('run file', () => {
  it('is written at mission start, then on schedule send and ack', async () => {
    const dir = fresh();
    const s = await start(dir);
    const r0 = readRunFile(dir)!;
    expect(r0.missionId).toBe(s.ground.missionId);
    expect(r0.sent).toEqual({});
    const f = await connectSim(s);
    const i = instructor(s); await i.opened;
    i.send({ type: 'schedule_send' });
    await waitFor(() => f.messages.find((m) => m.type === 'schedule'), 'schedule');
    const r1 = readRunFile(dir)!;
    expect(r1.sent.sim!.ackAtMs).toBeNull();
    expect(r1.sent.sim!.sentAtMs).toBeGreaterThan(0);
    expect(r1.sent.sim!.schedule.missionId).toBe(s.ground.missionId);
    f.ws.send(JSON.stringify({ type: 'schedule_ack', missionId: s.ground.missionId }));
    await waitFor(() => readRunFile(dir)!.sent.sim!.ackAtMs, 'ack in run file');
    expect(existsSync(join(dir, `${RUN_FILE}.tmp`))).toBe(false);
    await stop(s);
  });
  it('ignores a damaged or foreign file', () => {
    const dir = fresh();
    writeFileSync(join(dir, RUN_FILE), '{"version":1,"missionId":"../x"}');
    expect(readRunFile(dir)).toBeNull();
    writeFileSync(join(dir, RUN_FILE), '{torn');
    expect(readRunFile(dir)).toBeNull();
  });
  it('window arithmetic divides the schedule length by the clock rate', () => {
    const rec = { sentAtMs: 1000, ackAtMs: null, missionId: 'm-1', schedule: { validForS: 600, rate: 30 } as any };
    expect(windowEndMs(rec)).toBe(1000 + 20000);
    const run = { sent: { sim: rec } } as unknown as RunFile;
    expect(windowOpen(run, 20999)).toBe(true);
    expect(windowOpen(run, 21000)).toBe(false);
  });
});

describe('resume on restart', () => {
  it('keeps the session, logs, schedule state and history; does not re-upload the schedule', async () => {
    const dir = fresh();
    const { s, f, sched } = await runFirst(dir);
    f.mode = 2; f.met = 5; f.beacon(); f.beacon();
    await waitFor(async () => (await state(s)).view?.mode === 'POWER_SAVE', 'power save view');
    const id = s.ground.missionId;
    const evBefore = lines(join(dir, id, 'events.jsonl')).length;
    const pkBefore = lines(join(dir, id, 'packets.jsonl')).length;
    const sentAt = readRunFile(dir)!.sent.sim!.sentAtMs;
    f.close(); await stop(s);

    const s2 = await start(dir);
    const g = s2.ground;
    expect(g.missionId).toBe(id);
    expect(g.resumed).toBe(true);
    const ev = lines(join(dir, id, 'events.jsonl'));
    expect(ev.length).toBeGreaterThan(evBefore);
    expect(ev.slice(0, evBefore).map((e) => e.kind)).toContain('mission_start');
    expect(ev.filter((e) => e.kind === 'mission_start')).toHaveLength(1);
    expect(ev.filter((e) => e.kind === 'server_resumed')).toHaveLength(1);
    expect(lines(join(dir, id, 'packets.jsonl')).length).toBeGreaterThanOrEqual(pkBefore);
    expect(readRunFile(dir)!.sent.sim!.sentAtMs).toBe(sentAt);
    expect(JSON.parse(readFileSync(join(dir, id, 'mission.json'), 'utf8')).missionId).toBe(id);

    // history of the earlier run is back in the live store
    expect(g.history.query('sim', ['BATT_SOC.eff'], -Infinity, Infinity, Infinity).length).toBeGreaterThan(0);

    // the craft reconnects: paired, no new schedule, mode and contact from its telemetry
    const f2 = await connectSim(s2);
    // before any telemetry: schedule, ack and a clock that runs from the send time
    const v0 = await state(s2, 'instructor');
    expect(v0.view!.schedule!.events.length).toBe(sched.events.length);
    expect(v0.instructor!.scheduleAck?.sentAtMs).toBe(sentAt);
    expect(v0.view!.clockS).toBeGreaterThanOrEqual(0);
    f2.mode = 2; f2.met = 8; f2.beacon();
    const v1 = await waitFor(async () => { const x = await state(s2); return x.view?.mode === 'POWER_SAVE' ? x : false; }, 'view after reconnect');
    expect(f2.messages.find((m) => m.type === 'schedule')).toBeUndefined();
    expect(f2.messages.find((m) => m.type === 'paired')!.missionId).toBe(id);
    expect(v1.view!.powerSave.active).toBe(true);
    expect(v1.view!.contact).toBe('YES');
    expect(v1.view!.schedule).not.toBeNull();
    await stop(s2);
  });
  it('starts a new session when the window is over', async () => {
    const dir = fresh();
    const { s, f } = await runFirst(dir);
    const id = s.ground.missionId;
    f.close(); await stop(s);
    const run = readRunFile(dir)!;
    run.sent.sim!.sentAtMs -= (run.sent.sim!.schedule.validForS / run.sent.sim!.schedule.rate) * 1000 + 5000;
    writeRunFile(dir, run);
    const s2 = await start(dir);
    expect(s2.ground.resumed).toBe(false);
    expect(s2.ground.missionId).not.toBe(id);
    expect(readRunFile(dir)!.missionId).toBe(s2.ground.missionId);
    await stop(s2);
  });
  it('starts a new session when no schedule was ever sent', async () => {
    const dir = fresh();
    const s = await start(dir); const id = s.ground.missionId; await stop(s);
    const s2 = await start(dir);
    expect(s2.ground.resumed).toBe(false); expect(s2.ground.missionId).not.toBe(id);
    await stop(s2);
  });
  it('KLSAT_NEW_SESSION forces a fresh session', async () => {
    const dir = fresh();
    const { s, f } = await runFirst(dir);
    const id = s.ground.missionId; f.close(); await stop(s);
    const s2 = await start(dir, { newSession: true });
    expect(s2.ground.resumed).toBe(false); expect(s2.ground.missionId).not.toBe(id);
    expect(lines(join(dir, id, 'events.jsonl')).some((e) => e.kind === 'server_resumed')).toBe(false);
    await stop(s2);
  });
});

describe('command log across a restart', () => {
  const log = async (s: RunningServer, role: 'operator' | 'instructor' = 'operator') => (await state(s, role)).view?.commands ?? [];

  it('keeps the records, takes a late verification, sends again and does not reuse an id', async () => {
    const dir = fresh();
    const { s, f } = await runFirst(dir);
    f.beacon();
    await waitFor(async () => (await state(s)).view?.mode, 'beacon');
    const i = instructor(s); await i.opened;
    i.send({ type: 'fault', fault: 1, active: true });
    i.send({ type: 'command', name: 'PING' });
    const ping = await waitFor(async () => (await log(s)).find((c) => c.name === 'PING' && c.stage === 'completed'), 'completed');
    // already on disk, so a crash would not lose it
    expect(readRunFile(dir)!.commands!.targets.sim!.records.map((r) => r.name)).toContain('PING');
    f.close(); await stop(s);
    const saved = readRunFile(dir)!;
    saved.commands!.nextId += 1_000_000; // as if the clock of the restarted server were behind
    writeRunFile(dir, saved);

    const s2 = await start(dir);
    expect((await log(s2)).map((c) => c.name)).not.toContain('SET_FAULT');
    const f2 = await connectSim(s2); f2.beacon();
    await waitFor(async () => (await state(s2)).view?.mode, 'beacon after restart');
    expect((await log(s2)).find((c) => c.commandId === ping.commandId)).toMatchObject({ stage: 'completed', sends: 1 });
    const i2 = instructor(s2); await i2.opened;
    i2.send({ type: 'resend', commandId: ping.commandId });
    const again = await waitFor(async () => (await log(s2)).find((c) => c.commandId === ping.commandId && c.stages.length > ping.stages.length), 'verification of the resend');
    expect(again).toMatchObject({ name: 'PING', sends: 2 });
    expect(f2.received.filter((c) => c.commandId === ping.commandId)).toHaveLength(1);
    i2.send({ type: 'command', name: 'PING' });
    const next = await waitFor(async () => (await log(s2)).find((c) => c.commandId !== ping.commandId && c.name === 'PING'), 'new command');
    expect(next.commandId).toBeGreaterThanOrEqual(saved.commands!.nextId);
    await stop(s2);
  });

  it('resumes a run file written without a command log', async () => {
    const dir = fresh();
    const { s, f } = await runFirst(dir);
    f.close(); await stop(s);
    const old = readRunFile(dir)!; delete old.commands;
    writeRunFile(dir, old);
    const s2 = await start(dir);
    expect(s2.ground.resumed).toBe(true);
    expect(s2.ground.missionId).toBe(old.missionId);
    await stop(s2);
  });
});

describe('adoption of a run that predates the run file', () => {
  it('rebuilds the clock, schedule and ack from events.jsonl and mission.json', async () => {
    const dir = fresh();
    const { s, f } = await runFirst(dir);
    const id = s.ground.missionId;
    const run = readRunFile(dir)!;
    f.close(); await stop(s);
    rmSync(join(dir, RUN_FILE));                 // what the old code left: no run file
    expect(planResume({ sessionsDir: dir, nowMs: Date.now() })).toBeNull();

    const plan = adoptRun({ sessionsDir: dir, resumeSession: id, nowMs: Date.now() });
    expect(plan.missionId).toBe(id);
    // the schedule_sent event now carries sentAtMs, so the sent time is exact
    expect(plan.sent.sim!.sentAtMs).toBe(run.sent.sim!.sentAtMs);
    expect(plan.sent.sim!.ackAtMs).not.toBeNull();
    expect(plan.sent.sim!.schedule.events.length).toBe(run.sent.sim!.schedule.events.length);
    expect(plan.linkMode).toBe('MISSION');

    const s2 = await start(dir, { resumeSession: id });
    expect(s2.ground.resumed).toBe(true); expect(s2.ground.missionId).toBe(id);
    expect(readRunFile(dir)!.missionId).toBe(id);                       // run file exists again for the next restart
    const f2 = await connectSim(s2);
    const v = await state(s2, 'instructor');
    expect(v.view!.schedule).not.toBeNull();
    expect(v.instructor!.scheduleAck?.ackAtMs).not.toBeNull();
    expect(f2.messages.find((m) => m.type === 'schedule')).toBeUndefined();
    await stop(s2);
  });
  it('refuses when the schedule does not match, when the session is unknown or has no schedule_sent', () => {
    const dir = fresh();
    expect(() => adoptRun({ sessionsDir: dir, resumeSession: 'm-20000101-01', nowMs: Date.now() })).toThrow(/no session folder/);
    const id = 'm-20000101-02';
    mkdirSync(join(dir, id), { recursive: true });
    appendFileSync(join(dir, id, 'events.jsonl'), JSON.stringify({ t: 1, kind: 'mission_start', detail: { missionId: id } }) + '\n');
    expect(() => adoptRun({ sessionsDir: dir, resumeSession: id, nowMs: Date.now() })).toThrow(/never sent a schedule/);
    appendFileSync(join(dir, id, 'events.jsonl'), JSON.stringify({ t: 2, kind: 'schedule_sent', target: 'sim', detail: { rate: 1, startUtcMs: 5, linkMode: 'MISSION', events: 3 } }) + '\n');
    writeFileSync(join(dir, id, 'mission.json'), JSON.stringify({ schedule: { type: 'schedule', rate: 1, startUtcMs: 6, events: [1, 2, 3], validForS: 99999999999 }, scheduleMeta: {} }));
    expect(() => adoptRun({ sessionsDir: dir, resumeSession: id, nowMs: 3 })).toThrow(/does not match/);
  });
  it('refuses an expired schedule', () => {
    const dir = fresh(); const id = 'm-20000101-03';
    mkdirSync(join(dir, id), { recursive: true });
    appendFileSync(join(dir, id, 'events.jsonl'), JSON.stringify({ t: 1, kind: 'mission_start', detail: {} }) + '\n' + JSON.stringify({ t: 2, kind: 'schedule_sent', target: 'sim', detail: { rate: 1, startUtcMs: 5, linkMode: 'MISSION', events: 0 } }) + '\n');
    writeFileSync(join(dir, id, 'mission.json'), JSON.stringify({ schedule: { type: 'schedule', rate: 1, startUtcMs: 5, events: [], validForS: 10 }, scheduleMeta: {} }));
    expect(() => adoptRun({ sessionsDir: dir, resumeSession: id, nowMs: 1_000_000 })).toThrow(/run out/);
  });
});
