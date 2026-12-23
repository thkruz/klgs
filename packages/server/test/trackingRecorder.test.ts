import { describe, expect, it } from 'vitest';
import type { RadioView } from '@klgs/mission/api';
import { readTdm } from '@klgs/tracking-data';
import { PASSES_KEPT, SAMPLES_KEPT, TrackingRecorder } from '../src/trackingRecorder';
import type { TrackingReading } from '../src/trackingRecorder';

const T0 = Date.UTC(2026, 11, 23, 12);
const radio: RadioView = {
  state: 'locked', frequencyHz: 2245e6, bitRateBps: 1e6, requiredEbN0Db: 6, dish: { azDeg: 120.5, elDeg: 30.25 },
  carrierDbm: -90, ebN0Db: 20, marginDb: 14, dopplerHz: 1234.5,
};
/** A reading [s] seconds after the start, with mission time and real time alike. */
const at = (s: number, over: Partial<TrackingReading> = {}): TrackingReading => ({
  target: 'sim', station: 'Test station', craft: 'TEST-1', nowMs: T0 + s * 1000, utcMs: T0 + s * 1000, clock: 'utc', contact: 1, radio, ...over,
});
const counts = (r: TrackingRecorder) => r.list().map((p) => p.samples);

describe('the tracking recorder', () => {
  it('writes what the station measures, in the units of the book', () => {
    const r = new TrackingRecorder(); r.record(at(0)); r.record(at(1));
    const [segment] = readTdm(r.tdm(T0)!).segments;
    expect(segment.metadata).toMatchObject({ TIME_SYSTEM: 'UTC', PARTICIPANT_1: 'Test station', PARTICIPANT_2: 'TEST-1', MODE: 'SEQUENTIAL', PATH: '2,1', ANGLE_TYPE: 'AZEL' });
    expect(segment.comments![0]).toMatch(/simulated/i);
    // C/N0 is Eb/N0 of 20 dB at 1 Mbit/s
    expect(segment.observations.slice(0, 6).map((o) => [o.keyword, o.value])).toEqual([
      ['TRANSMIT_FREQ_2', 2245000000], ['ANGLE_1', 120.5], ['ANGLE_2', 30.25], ['RECEIVE_FREQ', 2245001234.5], ['CARRIER_POWER', -120], ['PC_N0', 80],
    ]);
    expect(segment.observations.map((o) => o.time)).toEqual([...Array(6).fill(T0), ...Array(5).fill(T0 + 1000)]);
  });
  it('records only with a locked receiver and a known mission time', () => {
    const r = new TrackingRecorder();
    for (const state of ['cable', 'none', 'weak'] as const) r.record(at(0, { radio: { ...radio, state } }));
    r.record(at(1, { utcMs: null }));
    expect(r.list()).toEqual([]); expect(r.tdm(T0)).toBeNull();
  });
  it('takes a sample each real second, and each 10 s of mission time when that runs faster', () => {
    const slow = new TrackingRecorder();
    for (let i = 0; i < 12; i++) slow.record(at(i / 4));
    expect(counts(slow)).toEqual([3]);
    const fast = new TrackingRecorder();
    for (let i = 0; i < 12; i++) fast.record(at(0, { nowMs: T0 + i * 250, utcMs: T0 + i * 15_000 }));
    expect(counts(fast)).toEqual([12]);
  });
  it('starts another pass for another contact, another clock or a clock set back, and times ascend in each', () => {
    const r = new TrackingRecorder();
    r.record(at(100)); r.record(at(101));
    r.record(at(102, { contact: 2 }));
    r.record(at(103, { contact: 2, clock: 'set' }));
    // a small step back is waited out
    r.record(at(104, { contact: 2, clock: 'set', utcMs: T0 + 90_000 })); r.record(at(105, { contact: 2, clock: 'set' }));
    r.record(at(106, { contact: 2, clock: 'set', utcMs: T0 }));
    r.record(at(107, { target: 'phone' }));
    expect(r.list().map((p) => [p.id, p.samples])).toEqual([['sim-1', 2], ['sim-2', 1], ['sim-3', 2], ['sim-4', 1], ['phone-1', 1]]);
    expect(readTdm(r.tdm(T0, { target: 'phone' })!).segments).toHaveLength(1);
    expect(readTdm(r.tdm(T0, { pass: 'sim-3' })!).segments[0].observations).toHaveLength(11);
    expect(r.tdm(T0, { pass: 'sim-9' })).toBeNull();
  });
  it('starts another pass after a long silence, also with the same contact number, and picks passes by time', () => {
    const r = new TrackingRecorder();
    r.record(at(0)); r.record(at(290)); r.record(at(5400)); expect(counts(r)).toEqual([2, 1]);
    const n = (fromMs: number, toMs: number) => { const t = r.tdm(T0, { fromMs, toMs }); return t ? readTdm(t).segments.length : 0; };
    expect([n(T0, T0 + 9e6), n(T0 + 100_000, T0 + 200_000), n(T0 + 400_000, T0 + 500_000), n(T0 + 5_400_000, T0 + 9e6)]).toEqual([2, 1, 0, 1]);
  });
  it('keeps a bounded number of passes and samples, thinned with the newest kept', () => {
    const many = new TrackingRecorder();
    for (let i = 0; i < PASSES_KEPT + 3; i++) many.record(at(i, { contact: i }));
    expect(many.list()).toHaveLength(PASSES_KEPT); expect(many.list()[0].id).toBe('sim-4');
    const long = new TrackingRecorder();
    for (let i = 0; i <= SAMPLES_KEPT; i++) long.record(at(i));
    const [p] = long.list();
    expect(p.samples).toBeLessThanOrEqual(SAMPLES_KEPT);
    expect([p.startUtcMs, p.endUtcMs]).toEqual([T0, T0 + SAMPLES_KEPT * 1000]);
  });
  it('reads its log again, goes on with the same pass and numbers the next one after it', () => {
    const lines: string[] = [];
    const first = new TrackingRecorder((l) => lines.push(l)); first.record(at(0)); first.record(at(1));
    const again = new TrackingRecorder(); again.restore(`${lines.join('\n')}\n{"id":"sim-1","s":[1`);
    expect(again.list()).toEqual(first.list()); expect(again.tdm(T0)).toBe(first.tdm(T0));
    again.record(at(2)); again.record(at(3, { contact: 2 }));
    expect(again.list().map((p) => [p.id, p.samples])).toEqual([['sim-1', 3], ['sim-2', 1]]);
  });
});
