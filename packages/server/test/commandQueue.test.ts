import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPCODE, SequenceCounter, decode, encode } from '@klgs/mission-klsat/codec';
import type { Command } from '@klgs/mission-klsat/codec';
import type { ClientMessage, CommandMessage, ConsolePosition, Role } from '@klgs/mission/api';
import { Ground } from '../src/ground';
import { startServer } from '../src/app';
import { readRunFile } from '../src/runFile';
import { FakeFlight } from './fakeFlight';

const hello = JSON.parse(JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/protocol/hello-fixtures.json'), 'utf8')).find((f: any) => f.name === 'hello-sim-klsat-2').text);
delete hello.craft.radio; // no modeled radio link: every frame arrives
const dirs: string[] = [];
const folder = () => { const d = mkdtempSync(join(tmpdir(), 'klgs-queue-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const PING: CommandMessage = { type: 'command', name: 'PING' };
const CAPTURE: CommandMessage = { type: 'command', name: 'CAPTURE' };

function rig(earlier?: { dir: string; t: number }) {
  const dir = earlier?.dir ?? folder(); let t = earlier?.t ?? Date.UTC(2026, 11, 19, 6), steady = 0;
  const g = new Ground({ sessionsDir: dir, schedulesDir: join(__dirname, '..', 'schedules'), port: 0, hosts: [], liveSchedule: true, ootkVersion: 'test', now: () => t, clock: () => steady });
  const sent: Command[] = []; const seq = new SequenceCounter();
  const connect = () => {
    const link = { send: (d: any) => { if (typeof d !== 'string') sent.push(decode(d) as Command); }, close: () => undefined };
    g.flightConnected('sim', link); g.flightText('sim', JSON.stringify(hello)); return link;
  };
  const packet = (p: object) => g.flightBinary('sim', encode({ utcMs: t, playback: false, ...p } as never));
  const ch = { physical: null, simulated: 50, effective: 50, source: 2, policy: 1, quality: 0, sampleAgeMs: 0 };
  const hk = (contact = 1) => packet({ kind: 'housekeeping', seq: seq.next(1), mode: 1, missionElapsedS: 10, contact, sun: 2, linkMode: 1, channels: Array(7).fill(ch), imageCount: 0, lastImageId: 0, captureState: 0, recorderDepth: 0, bootCount: 1 });
  const answer = (commandId: number, stage: 'ACCEPTED' | 'COMPLETED' | 'REJECTED') => packet({ kind: 'verification', seq: seq.next(9), commandId, stage: STAGE[stage], reason: 0, payload: { type: 'none' } });
  const say = (m: ClientMessage, position: ConsolePosition = 'FLIGHT', role: Role = 'operator') => g.handleMessage(role, m, position);
  const add = (command: CommandMessage, position?: ConsolePosition) => say({ type: 'command_queue', action: 'add', command }, position);
  const view = (role: Role = 'operator', position: ConsolePosition = 'FLIGHT') => g.snapshot(role, 0, position).view!;
  // the ground asks for the picture list by itself, which is not part of the queue
  const queued = () => sent.filter((c) => c.opcode !== OPCODE.LIST_IMAGES);
  return { g, dir, connect, packet, hk, answer, say, add, view, queued, now: () => t, step: (ms: number) => { t += ms; steady += ms; }, setClock: (ms: number) => { t += ms; }, queue: () => view().commandQueue! };
}
const dictionary = JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/protocol/dictionary.json'), 'utf8'));
const STAGE = Object.fromEntries(Object.entries(dictionary.enums.stage as Record<string, string>).map(([n, name]) => [name, Number(n)]));

describe('the command queue in a ground session', () => {
  it('waits for contact, then sends one command after the other', () => {
    const r = rig(); r.connect(); r.hk(0);
    expect(r.say(PING)).toMatch(/no contact/u); expect(r.add(PING, 'COMMS')).toBeNull(); expect(r.add(CAPTURE, 'PAYLOAD')).toBeNull(); r.g.queueTick();
    expect(r.queued()).toHaveLength(0); expect(r.queue()).toMatchObject({ paused: null, waitingFor: expect.stringMatching(/no contact/u), entries: [{ position: 'COMMS' }, { position: 'PAYLOAD' }] });
    r.step(1000); r.hk(1); r.g.queueTick(); r.g.queueTick(); expect(r.queued().map((c) => c.opcode)).toEqual([OPCODE.PING]);
    const id = r.queued()[0].commandId; r.answer(id, 'ACCEPTED'); r.g.queueTick(); expect(r.queued()).toHaveLength(1);
    r.answer(id, 'COMPLETED'); r.g.queueTick(); expect(r.queued().map((c) => c.opcode)).toEqual([OPCODE.PING, OPCODE.CAPTURE]);
    r.answer(r.queued()[1].commandId, 'REJECTED'); r.g.queueTick(); expect(r.queue().paused!.reason).toMatch(/^CAPTURE was rejected/u);
    expect(r.view().commandAudit.filter((a) => a.outcome === 'sent' && a.name !== 'LIST_IMAGES').map((a) => a.position)).toEqual(['PAYLOAD', 'COMMS']);
  });
  it('keeps waiting for an accepted picture while another one arrives, but not for one that got no answer', () => {
    for (const accepted of [true, false]) {
      const r = rig(); r.connect(); r.hk(1); r.add({ type: 'command', name: 'GET_IMAGE', imageId: 2 }); r.g.queueTick();
      const id = r.queued()[0].commandId; if (accepted) r.answer(id, 'ACCEPTED');
      for (let i = 0; i < 3; i++) { r.step(10_000); r.hk(1); r.packet({ kind: 'imageChunk', seq: 100 + i, imageId: 1, chunkIndex: i, chunkCount: 9, totalLength: 9000, crc32: 1, dataHex: '00' }); r.g.queueTick(); }
      expect(r.queue().paused === null, `accepted: ${accepted}`).toBe(accepted);
      r.step(21_000); r.hk(1); r.g.queueTick(); expect(r.queue().paused!.reason).toMatch(/answer in 20 s/u);
    }
  });
  it('waits for a picture that still arrives after the clock of the computer was set back', () => {
    const r = rig(); r.connect(); r.hk(1);
    const chunk = (imageId: number, i: number) => r.packet({ kind: 'imageChunk', seq: imageId * 100 + i, imageId, chunkIndex: i, chunkCount: 9, totalLength: 9000, crc32: 1, dataHex: '00' });
    chunk(1, 0); r.add({ type: 'command', name: 'GET_IMAGE', imageId: 2 }); r.g.queueTick(); r.answer(r.queued()[0].commandId, 'ACCEPTED'); r.g.queueTick();
    r.setClock(-3_600_000);
    for (let i = 0; i < 3; i++) { r.step(10_000); r.hk(1); chunk(2, i); r.g.queueTick(); }
    expect(r.queue().paused).toBeNull(); r.step(21_000); r.hk(1); r.g.queueTick(); expect(r.queue().paused!.reason).toMatch(/answer in 20 s/u);
  });
  it('stops waiting for a lost picture although others are asked for later', () => {
    const get = (imageId: number): CommandMessage => ({ type: 'command', name: 'GET_IMAGE', imageId });
    for (const arrives of [false, true]) {
      const r = rig(); r.connect(); r.hk(1);
      r.g.flightText('sim', JSON.stringify({ ...hello, capabilities: { ...hello.capabilities, imageRanges: true } })); r.hk(1);
      const piece = (imageId: number, n: number) => r.packet({ kind: 'imageChunk', seq: 100 + n, imageId, chunkIndex: n % 9, chunkCount: 9, totalLength: 9000, crc32: 1, dataHex: '00' });
      piece(1, 0); r.step(1000); r.hk(1);
      r.add(get(2)); r.g.queueTick(); r.answer(r.queued()[0].commandId, 'ACCEPTED'); r.g.queueTick();
      let stoppedAtS = 0;
      for (let s = 5; s <= 60 && !stoppedAtS; s += 5) {
        r.step(5000); r.hk(1);
        // either a request that brings nothing, or new pictures whose pieces do arrive
        expect(r.say(get(arrives ? 2 + s : 1))).toBeNull(); if (arrives) piece(2 + s, s);
        r.g.queueTick(); if (r.queue().paused) stoppedAtS = s;
      }
      expect(stoppedAtS, `pieces arrive: ${arrives}`).toBe(25);
    }
  });
  it('needs housekeeping of the present connection, not of the one before', () => {
    const r = rig(); r.connect(); r.hk(1); r.connect(); r.add(PING); r.g.queueTick(); expect(r.queued()).toHaveLength(0);
    r.hk(1); r.g.queueTick(); expect(r.queued()).toHaveLength(1);
  });
  it('knows a connection that a newer one replaced', () => {
    const r = rig(); const old = r.connect(); expect(r.g.isCurrentLink('sim', old)).toBe(true);
    const next = r.connect(); expect(r.g.isCurrentLink('sim', old)).toBe(false); expect(r.g.isCurrentLink('sim', next)).toBe(true);
  });
  it('stops at a command hold and goes on after it', () => {
    const r = rig(); r.connect(); r.hk(0); r.add(PING); r.say({ type: 'command_hold', action: 'place', reason: 'check' }, 'CYBER'); r.hk(1); r.g.queueTick();
    expect(r.queued()).toHaveLength(0); expect(r.add(PING)).toMatch(/on hold/u);
    r.say({ type: 'command_hold', action: 'lift' }, 'CYBER'); r.g.queueTick(); expect(r.queued()).toHaveLength(1);
  });
  it('logs every action, and a try without authority in the security log', () => {
    const r = rig(); r.connect(); r.hk(0); r.add(PING); expect(r.add(CAPTURE, 'EPS')).toMatch(/authority/u); expect(r.add(PING, 'WALL')).toBe('the wall display is read-only');
    r.say({ type: 'command_queue', action: 'clear' });
    const logged = readFileSync(join(r.dir, r.g.missionId, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.kind === 'command_queue').map((e) => e.detail);
    expect(logged).toMatchObject([{ action: 'add', role: 'operator', position: 'FLIGHT' }, { action: 'add', position: 'EPS', rule: 'authority' }, { action: 'add', position: 'WALL', rule: 'authority' }, { action: 'clear', position: 'FLIGHT' }]);
    const security = JSON.stringify(readRunFile(r.dir)!.security); expect(security).toMatch(/Tried the queue action add on CAPTURE without the authority/u); expect(security).toMatch(/operator at WALL/u);
  });
  it('a replay has none', () => {
    const r = rig(); r.connect(); r.hk(0); r.add(PING);
    const console1 = {}; const replay = r.g as any; replay.replay.status = {}; replay.replayViewers.add(console1);
    expect(r.g.handleMessage('operator', { type: 'command_queue', action: 'add', command: PING }, 'FLIGHT', console1)).toMatch(/^replay: commands are disabled/u);
    replay.replay.status = null;
    expect(r.queue().entries).toHaveLength(1);
  });
  it('a restarted server keeps it, paused when a command was waiting for its answer', () => {
    const a = rig(); a.connect(); a.g.handleMessage('instructor', { type: 'schedule_send' }); a.hk(0); a.add(PING); a.add(CAPTURE);
    const b = rig({ dir: a.dir, t: a.now() + 5000 }); expect(b.g.resumed).toBe(true); b.connect(); b.hk(0);
    expect(b.queue()).toMatchObject({ paused: null, entries: [{ name: 'PING' }, { name: 'CAPTURE' }] });
    b.hk(1); b.g.queueTick(); const id = b.queued()[0].commandId;
    const c = rig({ dir: a.dir, t: b.now() + 5000 }); c.connect(); c.hk(1); c.g.queueTick(); expect(c.queued()).toHaveLength(0);
    expect(c.queue()).toMatchObject({ paused: { role: null }, entries: [{ name: 'PING', state: 'unanswered', commandId: id }, { name: 'CAPTURE', state: 'queued' }] });
    expect(c.say({ type: 'command_queue', action: 'resume' })).toBeNull(); c.g.queueTick(); expect(c.queued().map((x) => x.commandId)).toEqual([id]);
  });
});

describe('the server timer', () => {
  it('sends a queued command over a real connection', async () => {
    const s = await startServer({ port: 0, devToken: 'dev', sessionsDir: folder(), broadcastMs: 50, quiet: true });
    const f = new FakeFlight({ port: s.port, token: 'dev', target: 'sim' });
    const until = async (done: () => boolean, what: string) => { const end = Date.now() + 5000; while (!done()) { if (Date.now() > end) throw new Error(`timeout waiting for ${what}`); await new Promise((r) => setTimeout(r, 20)); } };
    try {
      await f.connect(); f.hello(); await until(() => f.messages.some((m) => m.type === 'paired'), 'paired');
      expect(s.ground.handleMessage('operator', { type: 'command_queue', action: 'add', command: PING })).toBeNull();
      f.ws.send(encode(f.hk())); await until(() => f.received.some((c) => c.opcode === OPCODE.PING), 'the queued command');
      await until(() => s.ground.snapshot('operator', 0, 'FLIGHT').view!.commandQueue!.entries.length === 0, 'its answer');
    } finally { f.close(); await s.close(); }
  });
});

describe('the ages of readings', () => {
  it('sensor sources, autonomy and temperatures go stale when the link is gone', () => {
    const r = rig(); const link = r.connect(); r.hk(1); expect(r.view().readingAges).toEqual({ sensorSources: null, autonomy: null, thermal: null });
    r.packet({ kind: 'sensors', seq: 1, lightLux: 1, pressureHpa: 1000, proximityCm: 5, accel: [0, 0, 9], gyro: [0, 0, 0], mag: [1, 2, 3], source: 2, sampleAgeMs: 0, fieldSources: Array(6).fill(2) });
    r.packet({ kind: 'craftStatus', seq: 1, wheelRpm: [0, 0, 0], dipoleAm2: [0, 0, 0], panelW: Array(6).fill(1), source: 2, control: { mode: 1, modeReason: 0, sunAngleDeg: 5 }, thermal: { tempC: Array(7).fill(20), heaterOn: false } });
    const age = (ageMs: number, stale: boolean) => ({ sensorSources: { ageMs, stale }, autonomy: { ageMs, stale }, thermal: { ageMs, stale } });
    r.step(1000); expect(r.view().readingAges).toEqual(age(1000, false));
    r.g.flightClosed('sim', link); r.step(60_000); expect(r.view()).toMatchObject({ readingAges: age(61_000, true) }); expect(r.view().thermal).not.toBeNull();
  });
});
