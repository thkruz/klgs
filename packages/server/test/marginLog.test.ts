import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { KLSAT_TLE, OrbitModel } from '@klgs/passes';
import { Ground } from '../src/ground';
import { MarginLog } from '../src/marginLog';

describe('the log of measured margins', () => {
  const s = (utcMs: number, marginDb: number | null = 1) => ({ utcMs, marginDb, atMs: utcMs });
  const pass = { aosMs: 100_000, losMs: 700_000 };
  const times = (m: MarginLog, p = pass) => m.of(p).map((x) => x.utcMs);

  it('keeps one pass in order of time', () => {
    const m = new MarginLog();
    for (const t of [50_000, 110_000, 120_000, 115_000]) m.add(pass, s(t));
    expect(times(m)).toEqual([110_000, 115_000]);
    m.add({ aosMs: 900_000, losMs: 1_500_000 }, s(910_000));
    expect(times(m)).toEqual([]);
  });

  it('forgets the first run of a pass that is flown again', () => {
    const m = new MarginLog();
    for (const t of [110_000, 120_000, 20_000]) m.add(pass, s(t));
    expect(times(m)).toEqual([]);
  });

  it('goes on after a restart', () => {
    const m = new MarginLog(); m.add(pass, s(pass.aosMs + 1000)); m.add(pass, s(pass.aosMs + 2000, null));
    const again = new MarginLog(JSON.parse(JSON.stringify(m.snapshot())));
    expect(again.of(pass)).toEqual(m.of(pass));
    again.add(pass, s(pass.aosMs + 3000));
    expect([times(again).length, times(m).length]).toEqual([3, 2]);
  });
  it('keeps a pass when a new schedule starts in the middle of it', () => {
    const m = new MarginLog();
    m.add(pass, s(300_000)); m.add({ aosMs: 250_000, losMs: 700_400 }, s(310_000));
    expect(times(m, { aosMs: 250_000, losMs: 700_400 })).toEqual([300_000, 310_000]);
  });
});

describe('the measured margins of a craft', () => {
  const hello = JSON.parse(JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/protocol/hello-fixtures.json'), 'utf8')).find((f: { name: string }) => f.name === 'hello-sim-klsat-2').text);
  const dir = mkdtempSync(join(tmpdir(), 'klgs-margin-'));
  let now = Date.UTC(2026, 11, 19, 6);
  const ground = new Ground({ sessionsDir: dir, schedulesDir: join(__dirname, '../schedules'), port: 0, hosts: [], liveSchedule: true, ootkVersion: 'test', now: () => now });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const get = () => ground.linkMargin('sim');

  it('stand beside a prediction that does not move with them', () => {
    expect(get()).toMatchObject({ prediction: null, nowMs: null, measured: [] });
    for (const id of ['sim', 'phone'] as const) {
      ground.flightConnected(id, { send: () => undefined, close: () => undefined });
      ground.flightText(id, JSON.stringify({ ...hello, target: id }));
    }
    ground.handleMessage('instructor', { type: 'link_mode', mode: 'MISSION' } as never);
    const meta = (ground.snapshot('instructor', 0, 'FLIGHT').instructor!.schedule as { currentMeta: { passes: { aosS: number; losS: number }[] }; current: { startUtcMs: number } });
    const first = meta.currentMeta.passes[0], aos = meta.current.startUtcMs + first.aosS * 1000;
    const orbit = new OrbitModel(KLSAT_TLE).sat;
    let craftMs = aos + 60_000;
    const fly = (seconds: number, state: object = {}) => {
      for (let i = 0; i < seconds; i++) {
        now += 1000;
        const utcMs = craftMs += 1000, e = orbit.eci(new Date(utcMs))!;
        ground.flightText('sim', JSON.stringify({ type: 'sim_state', utcMs, rate: 1, linkMode: 'MISSION', transmitting: true, rKm: [e.position.x, e.position.y, e.position.z], vKmS: [e.velocity.x, e.velocity.y, e.velocity.z], q: [0, 0, 0, 1], ...state }));
        ground.radioTick();
      }
      return get();
    };
    const got = fly(60);
    expect(got.prediction!.points.length).toBeGreaterThan(10);
    expect(got.measured).toHaveLength(60);
    const last = got.measured[59];
    expect(last.utcMs).toBe(got.nowMs);
    expect(last.marginDb).toBeGreaterThan(0);

    // A lower rate shows in the receiver, not in the prediction, and the samples stay comparable. A lost signal moves nothing.
    const slow = fly(20, { downlinkBitRateBps: 125_000 });
    expect(slow.rateDb).toBeCloseTo(9.03, 1);
    expect(Math.abs(slow.measured[79].marginDb! - last.marginDb!)).toBeLessThan(4);
    expect(slow.prediction).toEqual(got.prediction);
    const lost = fly(3, { downlinkBitRateBps: 125_000, transmitting: false });
    expect(lost.measured[82].marginDb).toBeNull();
    expect(lost.prediction).toEqual(got.prediction);

    // The other craft has its own.
    expect(ground.linkMargin('phone').measured.filter((m) => m.marginDb !== null)).toEqual([]);
    expect(ground.linkMargin('replay')).toMatchObject({ prediction: null, measured: [] });

    // A restarted server goes on with the same samples.
    ground.handleMessage('instructor', { type: 'schedule_send' } as never); ground.flightText('sim', JSON.stringify({ type: 'schedule_ack' }));
    ground.close();
    const again = new Ground({ sessionsDir: dir, schedulesDir: join(__dirname, '../schedules'), port: 0, hosts: [], liveSchedule: true, ootkVersion: 'test', now: () => now });
    again.flightConnected('sim', { send: () => undefined, close: () => undefined }); again.flightText('sim', JSON.stringify({ ...hello, target: 'sim' }));
    const before = lost.measured.length, utcMs = craftMs += 1000, e = orbit.eci(new Date(utcMs))!; now += 1000;
    again.flightText('sim', JSON.stringify({ type: 'sim_state', utcMs, rate: 1, linkMode: 'MISSION', transmitting: true, rKm: [e.position.x, e.position.y, e.position.z], vKmS: [e.velocity.x, e.velocity.y, e.velocity.z], q: [0, 0, 0, 1] }));
    again.radioTick();
    expect(again.linkMargin('sim').measured.slice(0, before)).toEqual(lost.measured);
  }, 20_000);
});
