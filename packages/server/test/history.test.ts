import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decode, encode, toHex } from '@klgs/mission-klsat/codec';
import type { Housekeeping, Packet, Sensors } from '@klgs/mission-klsat/codec';
import { HistoryStore, Series, channelCatalog, quaternionToEulerDeg, rebuildFromFile } from '../src/history';
import { HistoryApi } from '../src/historyApi';

const T0 = 1_797_638_400_000;
const hk = (utcMs: number, soc: number, playback = false): Housekeeping => ({
  kind: 'housekeeping', seq: 0, utcMs, playback, mode: 1, missionElapsedS: 1, contact: 1, sun: 2, linkMode: 1,
  channels: [
    { physical: soc, simulated: 50, effective: soc, source: 1, policy: 0, quality: 0, sampleAgeMs: 0 },
    ...Array.from({ length: 5 }, () => ({ physical: null, simulated: 1, effective: 1, source: 2, policy: 1, quality: 0, sampleAgeMs: 0 })),
  ],
  imageCount: 0, lastImageId: 0, captureState: 0, recorderDepth: 3, bootCount: 1,
});
const sens = (utcMs: number, light: number | null, playback = false): Sensors => ({
  kind: 'sensors', seq: 0, utcMs, playback, lightLux: light, pressureHpa: 1013, proximityCm: 5,
  accel: [0.1, 0.2, 9.8], gyro: [0, 0, 0.5], mag: [20, 5, -40], source: 1, sampleAgeMs: 10,
});

describe('craft status', () => {
  it('records wheels, torquers and panels, and skips a value with no sample', () => {
    const h = new HistoryStore();
    h.ingest('sim', {
      kind: 'craftStatus', seq: 0, utcMs: T0, playback: false, wheelRpm: [1200, -300, 0], dipoleAm2: [0.1, 0, -0.05],
      panelW: [2.5, 0, 0.75, 0, null, 1.25], source: 2, control: { mode: 2, modeReason: 1, sunAngleDeg: 0.5 },
      thermal: { tempC: [40, -6, 30, 3, 11, 12, 21], heaterOn: true }, pointing: { target: 2, nadirAngleDeg: 1.5 },
    }, T0);
    expect(h.query('sim', ['NADIR_ANGLE'], T0 - 1, T0 + 1, 10)[0].v).toEqual([1.5]);
    expect(['TEMP_PX', 'TEMP_NZ', 'TEMP_INSIDE', 'BATT_HEATER'].map((id) => h.query('sim', [id], T0 - 1, T0 + 1, 10)[0].v[0])).toEqual([40, 12, 21, 1]);
    expect(h.query('sim', ['SUN_ANGLE'], T0 - 1, T0 + 1, 10)[0].v).toEqual([0.5]);
    const last = (id: string) => h.query('sim', [id], T0 - 1, T0 + 1, 10)[0].v;
    expect(last('WHEEL_Y')).toEqual([-300]);
    expect(last('MTQ_Z')).toEqual([-0.05]);
    expect(last('PANEL_NZ')).toEqual([1.25]);
    expect(last('PANEL_PZ')).toEqual([]);
  });
});

describe('Series', () => {
  it('appends, keeps time order for a late point and drops the oldest at the bound', () => {
    const s = new Series(5);
    for (const t of [10, 20, 30, 40]) s.insert(t, t, false);
    s.insert(25, 25, true);
    expect(Array.from({ length: s.length }, (_, i) => s.timeAt(i))).toEqual([10, 20, 25, 30, 40]);
    expect(s.flagAt(2)).toBe(1);
    s.insert(50, 50, false);
    expect(s.length).toBe(5);
    expect(s.timeAt(0)).toBe(20);
    s.insert(5, 5, true); // older than everything kept: dropped
    expect(s.timeAt(0)).toBe(20);
    s.insert(22, 22, true); // mid insert at the bound drops the oldest
    expect(Array.from({ length: s.length }, (_, i) => s.timeAt(i))).toEqual([22, 25, 30, 40, 50]);
  });
  it('downsampling keeps a single-sample spike and the minimum', () => {
    const s = new Series(100_000);
    for (let i = 0; i < 10_000; i++) s.insert(i, i === 6543 ? 999 : i === 3210 ? -999 : 1, false);
    const q = s.query(0, 10_000, 100);
    expect(q.downsampled).toBe(true);
    expect(q.count).toBe(10_000);
    expect(q.t.length).toBeLessThanOrEqual(100);
    expect(Math.max(...q.v)).toBe(999);
    expect(Math.min(...q.v)).toBe(-999);
    expect([...q.t].sort((a, b) => a - b)).toEqual(q.t);
    const all = s.query(2000, 2009, 100);
    expect(all.downsampled).toBe(false);
    expect(all.t.length).toBe(10);
  });
});

describe('HistoryStore', () => {
  it('splits housekeeping channels into physical, simulated and effective and skips no-sample values', () => {
    const h = new HistoryStore();
    h.ingest('phone', hk(T0, 80), T0);
    const r = h.query('phone', ['BATT_SOC.phys', 'BATT_SOC.sim', 'BATT_SOC.eff', 'EPS_GEN.phys', 'OBC_RECORDER_DEPTH'], 0, Infinity, 100);
    expect(r.map((x) => [x.id, x.v])).toEqual([['BATT_SOC.phys', [80]], ['BATT_SOC.sim', [50]], ['BATT_SOC.eff', [80]], ['EPS_GEN.phys', []], ['OBC_RECORDER_DEPTH', [3]]]);
  });
  it('keeps the sun sensor channel as measured, modeled and effective, and opens a protocol 1 log without it', () => {
    const h = new HistoryStore();
    const sun = { physical: 3, simulated: 128000, effective: 128000, source: 2, policy: 1, quality: 0, sampleAgeMs: 0 };
    const v2: Housekeeping = { ...hk(T0, 80), channels: [...hk(T0, 80).channels, sun] };
    expect(v2.channels.length).toBe(7);
    h.ingest('phone', decode(encode(v2)), T0);
    h.ingest('phone', decode(encode(hk(T0 + 1000, 80))), T0 + 1000);   // an old 6 channel frame in the same session
    const r = h.query('phone', ['SUN_ILLUM.phys', 'SUN_ILLUM.sim', 'SUN_ILLUM.eff'], 0, Infinity, 100);
    expect(r.map((x) => [x.id, x.v])).toEqual([['SUN_ILLUM.phys', [3]], ['SUN_ILLUM.sim', [128000]], ['SUN_ILLUM.eff', [128000]]]);
    const ids = channelCatalog().map((c) => c.id);
    for (const id of ['SUN_ILLUM.phys', 'SUN_ILLUM.sim', 'SUN_ILLUM.eff']) expect(ids).toContain(id);
  });
  it('derives roll, pitch and yaw in degrees from the quaternion', () => {
    const e = quaternionToEulerDeg(0, 0, Math.sin(Math.PI / 4), Math.cos(Math.PI / 4));
    expect(e.yaw).toBeCloseTo(90, 6); expect(e.roll).toBeCloseTo(0, 6); expect(e.pitch).toBeCloseTo(0, 6);
    const h = new HistoryStore();
    const att: Packet = { kind: 'attitude', seq: 0, utcMs: T0, playback: false, q: [0, 0, Math.sin(Math.PI / 4), Math.cos(Math.PI / 4)], source: 2, quality: 0, sampleAgeMs: 0 };
    h.ingest('sim', att, T0);
    expect(h.query('sim', ['ATT_YAW', 'ATT_QW'], 0, Infinity, 10)[0].v[0]).toBeCloseTo(90, 4);
  });
  it('stores sensor channels, skips NaN fields and measures frame gaps from live frames only', () => {
    const h = new HistoryStore();
    h.ingest('phone', sens(T0, 12000), T0 + 5);
    h.ingest('phone', sens(T0 + 1000, null), T0 + 1005);
    h.ingest('phone', sens(T0 + 2000, 11000), T0 + 3105);
    const q = (id: string) => h.query('phone', [id], 0, Infinity, 100)[0];
    expect(q('SENS_LIGHT').v).toEqual([12000, 11000]);
    expect(q('SENS_ACC_Z').v).toEqual([9.8, 9.8, 9.8]);
    expect(q('SENS_GYRO_Z').unit).toBe('rad/s');
    expect(q('LINK_SENS_GAP_MS').v).toEqual([1000, 2100]);
    h.ingest('phone', sens(T0 - 5000, 1, true), T0 + 4000);
    expect(q('LINK_SENS_GAP_MS').v).toEqual([1000, 2100]);
  });
  it('places playback frames at their sampled time and flags them', () => {
    const h = new HistoryStore();
    h.ingest('phone', sens(T0 + 10_000, 500), T0 + 10_000);
    for (let i = 0; i < 3; i++) h.ingest('phone', sens(T0 + 1000 * i, 100 + i, true), T0 + 11_000);
    const r = h.query('phone', ['SENS_LIGHT'], 0, Infinity, 100)[0];
    expect(r.t).toEqual([T0, T0 + 1000, T0 + 2000, T0 + 10_000]);
    expect(r.pb).toEqual([1, 1, 1, 0]);
  });
  it('keeps at most the bound per channel', () => {
    const h = new HistoryStore(50);
    for (let i = 0; i < 200; i++) h.ingest('phone', sens(T0 + i * 1000, i), T0 + i * 1000);
    const r = h.query('phone', ['SENS_LIGHT'], 0, Infinity, 1000)[0];
    expect(r.count).toBe(50);
    expect(r.v[0]).toBe(150);
    expect(h.pointCount('phone')).toBeLessThanOrEqual(50 * channelCatalog().length);
  });
});

describe('rebuild from packets.jsonl', () => {
  it('gives the same series as building live, skipping tx lines, invalid packets and a torn last line', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'klsat-hist-'));
    try {
      const live = new HistoryStore();
      const lines: string[] = [];
      const packets: [number, Packet][] = [[T0 + 10, hk(T0, 80)], [T0 + 20, sens(T0, 100)], [T0 + 1030, sens(T0 + 1000, 200)], [T0 + 2000, sens(T0 - 4000, 5, true)]];
      for (const [t, p] of packets) {
        live.ingest('phone', decode(encode(p)), t);
        lines.push(JSON.stringify({ t, target: 'phone', dir: 'rx', hex: toHex(encode(p)) }));
      }
      lines.splice(1, 0, JSON.stringify({ t: T0, target: 'phone', dir: 'tx', hex: toHex(encode(hk(T0, 1))) }), JSON.stringify({ t: T0, target: 'phone', dir: 'rx', hex: '1805' }));
      writeFileSync(join(dir, 'packets.jsonl'), lines.join('\n') + '\n{"t":1,"target":"ph');
      const rebuilt = await rebuildFromFile(join(dir, 'packets.jsonl'));
      const ids = channelCatalog().map((c) => c.id);
      expect(rebuilt.query('phone', ids, -Infinity, Infinity, 1e6)).toEqual(live.query('phone', ids, -Infinity, Infinity, 1e6));
      expect(rebuilt.channels('phone').length).toBeGreaterThan(10);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('HistoryApi', () => {
  it('rejects unknown channels and bad targets, clamps maxPoints, and routes appends to subscribers only', async () => {
    const h = new HistoryStore();
    h.ingest('phone', sens(T0, 7), T0);
    const api = new HistoryApi({ missionId: 'm-x-01', sessionsDir: join(tmpdir(), 'klsat-none'), history: h });
    const a = {}, b = {};
    expect((await api.handle(a, { type: 'history_query', reqId: 1, target: 'phone', channels: ['NOPE'] }))?.type).toBe('history_error');
    expect((await api.handle(a, { type: 'history_query', reqId: 1, target: 'moon', channels: ['SENS_LIGHT'] }))?.type).toBe('history_error');
    const ok = await api.handle(a, { type: 'history_query', reqId: 2, target: 'phone', channels: ['SENS_LIGHT'], maxPoints: 1e9 });
    expect(ok?.maxPoints).toBe(20000);
    expect(ok?.channels.SENS_LIGHT.v).toEqual([7]);
    await api.handle(a, { type: 'history_subscribe', target: 'phone', channels: ['SENS_LIGHT'] });
    const ap = api.appendsFor('phone', [{ id: 'SENS_LIGHT', t: 5, v: 6, pb: false }, { id: 'SENS_PRESS', t: 5, v: 1, pb: true }]);
    expect(ap).toEqual([{ client: a, message: { type: 'history_append', target: 'phone', points: { SENS_LIGHT: [[5, 6, 0]] } } }]);
    expect(api.appendsFor('sim', [{ id: 'SENS_LIGHT', t: 5, v: 6, pb: false }])).toEqual([]);
    // One subscription may cover the whole catalog, but nothing outside it.
    const all = channelCatalog().map((c) => c.id);
    expect((await api.handle(b, { type: 'history_subscribe', target: 'phone', channels: all }))?.type).toBe('history_subscribed');
    expect((await api.handle(b, { type: 'history_subscribe', target: 'phone', channels: [...all, 'SENS_LIGHT'] }))?.type).toBe('history_error');
    const clock = [{ fromMs: 1, missionMs: 1000, rate: 1 }], timed = new HistoryApi({ missionId: 'm-x-01', sessionsDir: join(tmpdir(), 'klsat-none'), history: h, clock: () => clock });
    expect((await timed.handle(a, { type: 'history_query', target: 'phone', channels: ['SENS_LIGHT'] }))?.clock).toEqual(clock);
    await timed.handle(a, { type: 'history_subscribe', target: 'phone', channels: ['SENS_LIGHT'] });
    const next = () => timed.appendsFor('phone', [{ id: 'SENS_LIGHT', t: 5, v: 6, pb: false }])[0].message.clock;
    expect([next(), next()]).toEqual([clock, undefined]); clock.push({ fromMs: 4, missionMs: 9000, rate: 1 }); expect([next(), next()]).toEqual([clock, undefined]);
    api.forget(b);
    api.forget(a);
    expect(api.appendsFor('phone', [{ id: 'SENS_LIGHT', t: 5, v: 6, pb: false }])).toEqual([]);
    expect(b).toBeDefined();
    expect((await api.handle(a, { type: 'history_query', target: 'phone', channels: ['SENS_LIGHT'], session: '../x' }))?.type).toBe('history_error');
  });
});
