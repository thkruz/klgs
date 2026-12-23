import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ClientMessage, Role } from '@klgs/mission/api';
import { encode } from '@klgs/mission-klsat/codec';
import { KLSAT_TLE, OrbitModel } from '@klgs/passes';
import type { Schedule } from '@klgs/passes';
import { Ground } from '../src/ground';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const hello = JSON.parse(JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/protocol/hello-fixtures.json'), 'utf8')).find((f: { name: string }) => f.name === 'hello-sim-klsat-2').text);
delete hello.craft.radio; // no modeled radio link: every frame arrives
const NOW = Date.UTC(2026, 11, 23, 19, 0, 0);

function rig() {
  const at = { ms: NOW };
  const dir = mkdtempSync(join(tmpdir(), 'klgs-time-')); dirs.push(dir);
  const g = new Ground({ sessionsDir: dir, schedulesDir: join(__dirname, '..', 'schedules'), port: 0, hosts: [], liveSchedule: true, ootkVersion: 'test', now: () => at.ms, clock: () => 0 });
  const schedules: Schedule[] = [];
  const connect = () => {
    g.flightConnected('sim', { send: (d: unknown) => { if (typeof d === 'string') { const m = JSON.parse(d); if (m.type === 'schedule') schedules.push(m); } }, close: () => undefined } as never);
    g.flightText('sim', JSON.stringify(hello));
    schedules.length = 0;
  };
  const hk = (linkMode: 0 | 1, soc: number, utcMs = NOW, missionElapsedS = 0, seq = 0) => {
    const ch = { physical: null, simulated: soc, effective: soc, source: 2, policy: 1, quality: 0, sampleAgeMs: 0 };
    g.flightBinary('sim', encode({ kind: 'housekeeping', utcMs, playback: false, seq, mode: 1, missionElapsedS, contact: 1, sun: 2, linkMode, channels: Array(7).fill(ch), imageCount: 0, lastImageId: 0, captureState: 0, recorderDepth: 0, bootCount: 1 } as never));
  };
  const say = (m: ClientMessage, role: Role = 'instructor') => g.handleMessage(role, m, 'FLIGHT');
  return { g, at, connect, hk, say, schedules };
}

describe('the instructor sets the time', () => {
  it('sends a schedule that starts exactly there, with the orbit, light and contact of that moment', () => {
    const r = rig(); r.connect(); r.hk(0, 63);
    const utcMs = NOW + 47 * 60_000;
    expect(r.say({ type: 'time_set', utcMs, rate: 10 })).toBeNull();
    expect(r.schedules).toHaveLength(1);
    const s = r.schedules[0]; const m = new OrbitModel(KLSAT_TLE); const at = m.position(utcMs);
    expect(s).toMatchObject({ startUtcMs: utcMs, rate: 10, linkMode: 'ENGINEERING', keepState: true });
    expect(s.power.initialSocPct).toBe(63);
    expect(s.track!.samples[0][0]).toBeCloseTo(at.latDeg, 1); expect(s.track!.samples[0][1]).toBeCloseTo(at.lonDeg, 1);
    expect(s.initial).toEqual({ contact: m.look(utcMs).contact, sun: { umbra: 0, penumbra: 1, sunlit: 2 }[m.sun(utcMs)] });
    expect(s.events.some((e) => e.kind === 'CAPTURE')).toBe(false);
  });
  it('keeps the link mode of the craft, also in a mission link, and can be used again at once', () => {
    const r = rig(); r.connect(); r.hk(1, 80);
    expect(r.say({ type: 'time_set', utcMs: NOW })).toBeNull(); expect(r.say({ type: 'time_set', utcMs: NOW - 3_600_000 })).toBeNull();
    expect(r.schedules.map((s) => [s.linkMode, s.rate, s.startUtcMs])).toEqual([['MISSION', 1, NOW], ['MISSION', 1, NOW - 3_600_000]]);
  });
  it('keeps a link mode that was chosen a moment ago, before the craft has reported it', () => {
    const r = rig(); r.connect(); r.hk(0, 80);
    expect(r.say({ type: 'link_mode', mode: 'MISSION' })).toBeNull(); expect(r.say({ type: 'time_set', utcMs: NOW })).toBeNull();
    r.g.flightText('sim', JSON.stringify({ type: 'schedule_ack', missionId: r.g.missionId })); expect(r.say({ type: 'time_set', utcMs: NOW })).toBeNull();
    expect(r.schedules.map((s) => s.linkMode)).toEqual(['MISSION', 'MISSION', 'MISSION']);
    // what the craft reports later counts again: it lost the schedule and is back on the cable
    r.g.flightText('sim', JSON.stringify({ type: 'schedule_ack', missionId: r.g.missionId })); r.at.ms += 2000; r.hk(0, 80, r.at.ms, 0, 1);
    r.say({ type: 'time_set', utcMs: NOW }); expect(r.schedules.at(-1)!.linkMode).toBe('ENGINEERING');
  });
  it('extends the schedule before it ends, from the moment the clock shows', () => {
    const r = rig(); r.connect(); r.hk(0, 80); r.say({ type: 'time_set', utcMs: NOW, rate: 60 }); const realS = r.schedules[0].validForS / 60;
    r.at.ms = NOW + (realS - 40) * 1000; r.g.timeTick(); expect(r.schedules).toHaveLength(1);
    r.at.ms = NOW + (realS - 20) * 1000; r.g.timeTick(); r.g.timeTick(); expect(r.schedules).toHaveLength(2);
    expect(r.schedules[1]).toMatchObject({ startUtcMs: NOW + (realS - 20) * 60_000, rate: 60, keepState: true });
  });
  it('leaves a generated schedule waiting, and the link mode that was chosen for it', () => {
    const r = rig(); r.connect(); r.hk(0, 80);
    expect(r.say({ type: 'schedule_generate', options: { rate: 30 } } as never)).toBeNull(); expect(r.say({ type: 'time_set', utcMs: NOW })).toBeNull();
    expect(r.say({ type: 'schedule_send' })).toBeNull(); expect(r.schedules.map((s) => [s.rate, !!s.keepState, s.linkMode])).toEqual([[1, true, 'ENGINEERING'], [30, false, 'MISSION']]);
  });
  describe('gives a picture the mission time of its capture', () => {
    const start = NOW + 47 * 60_000;
    const image = (imageId: number, capturedUtcMs: number) => ({ imageId, length: 5, crc32: imageId, capturedUtcMs });
    /** Time set to [start] at rate 10; the clock of the craft is [ahead] ms ahead of the ground's. */
    const flown = (ahead = 0) => {
      const r = rig(); r.connect(); r.hk(0, 80); r.say({ type: 'time_set', utcMs: start, rate: 10 }); let seq = 100;
      const ack = () => r.g.flightText('sim', JSON.stringify({ type: 'schedule_ack', missionId: r.g.missionId }));
      const hk = (missionElapsedS: number) => { r.at.ms += 100; r.hk(0, 80, r.at.ms + ahead, missionElapsedS, seq++); };
      const list = (...images: ReturnType<typeof image>[]) => {
        expect(r.say({ type: 'command', target: 'sim', name: 'LIST_IMAGES' } as never)).toBeNull();
        const { commandId } = r.g.snapshot('instructor', 0).view!.commands.filter((c) => c.name === 'LIST_IMAGES').sort((x, y) => y.commandId - x.commandId)[0];
        for (const stage of [1, 2]) r.g.flightBinary('sim', encode({ kind: 'verification', seq: seq++, utcMs: r.at.ms + ahead, playback: false, commandId, stage, reason: 0, payload: stage === 2 ? { type: 'list', images } : { type: 'none' } } as never));
        return Object.fromEntries(r.g.snapshot('instructor', 0).view!.imageCatalog.map((e) => [e.imageId, e.capturedMissionMs]));
      };
      return { ...r, ack, hk, list };
    };
    it('also when the clock of the craft is off, and none from before the clock was set', () => {
      for (const ahead of [0, 5000, -5000]) {
        const f = flown(ahead); f.ack(); f.at.ms = NOW + 59_900; f.hk(600);
        expect(f.list(image(1, NOW - 1000 + ahead), image(2, NOW + 20_000 + ahead))).toEqual({ 1: null, 2: start + 200_000 });
      }
    });
    it('none while the craft has not confirmed the schedule, and the right one after that', () => {
      const f = flown(); f.at.ms = NOW + 20_000; f.hk(3020); expect(f.list(image(1, NOW + 5000))).toEqual({ 1: null });
      f.ack(); f.hk(202); expect(f.list(image(1, NOW + 5000))).toEqual({ 1: start + 202_000 - (f.at.ms - NOW - 5000) * 10 });
    });
    it('none once the craft has lost the schedule', () => {
      const f = flown(); f.ack(); f.at.ms = NOW + 160_000; f.hk(0); expect(f.list(image(1, NOW + 40_000), image(2, f.at.ms))).toEqual({ 1: null, 2: null });
    });
    it('also for a picture from before the schedule was extended', () => {
      const f = flown(); f.ack(); f.at.ms = NOW + 59_900; f.hk(600);
      f.at.ms = NOW + (f.schedules[0].validForS / 10 - 20) * 1000; f.g.timeTick(); expect(f.schedules).toHaveLength(2);
      f.ack(); f.at.ms += 9900; f.hk(100);
      expect(f.list(image(1, NOW - 5000), image(2, NOW + 60_000))).toEqual({ 1: null, 2: start + 600_000 });
    });
  });
  it('refuses an operator, a bad value and a craft that is not connected', () => {
    const r = rig();
    expect(r.say({ type: 'time_set', utcMs: NOW })).toMatch(/no connected target/u);
    r.connect(); r.hk(0, 80);
    expect(r.say({ type: 'time_set', utcMs: NOW }, 'operator')).toBe('instructor only');
    for (const utcMs of [NaN, Infinity, 0, 'x', null]) expect(r.say({ type: 'time_set', utcMs } as never)).toMatch(/within one year/u);
    for (const rate of [0, -1, NaN, 1e6, 'x']) expect(r.say({ type: 'time_set', utcMs: NOW, rate } as never)).toMatch(/rate must be/u);
    expect(r.schedules).toHaveLength(0);
  });
});
