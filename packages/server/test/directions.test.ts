import { describe, expect, it } from 'vitest';
import { calcGmst, eci2lla, Satellite, SunBody } from 'ootk';
import type { TleLine1, TleLine2 } from 'ootk';
import { missionTimeMs, orbitDirections } from '../src/directions';
import type { PositionSample } from '../src/directions';

type V3 = [number, number, number];
const DEG = 180 / Math.PI;
const apart = (a: readonly number[], b: readonly number[]) => Math.acos(Math.min(1, Math.max(-1, (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / Math.hypot(...a) / Math.hypot(...b)))) * DEG;
// The ISS, from ootk's documentation: an orbit that SGP4 flies, so the expected directions do not come from the code under test.
const iss = new Satellite({
  tle1: '1 25544U 98067A   24001.50000000  .00016717  00000-0  10270-3 0  9000' as TleLine1,
  tle2: '2 25544  51.6400 208.9163 0006317  69.9862  25.2906 15.54225995    10' as TleLine2,
});
const t0 = Date.UTC(2024, 0, 1, 12);
const state = (ms: number) => { const s = iss.eci(new Date(ms))!; return { r: [s.position.x, s.position.y, s.position.z] as V3, v: [s.velocity.x, s.velocity.y, s.velocity.z] as V3 }; };
const sample = (ms: number): PositionSample => {
  const { r } = state(ms); const l = eci2lla({ x: r[0], y: r[1], z: r[2] } as never, calcGmst(new Date(ms)).gmst);
  return { utcMs: ms, latDeg: l.lat, lonDeg: l.lon, altKm: l.alt };
};

describe('directions from position telemetry', () => {
  it.each([[5_000, 0], [5_000, 1_000], [150_000, 140_000], [600_000, 600_000]])('match the orbit with samples %i ms apart, %i ms later', (gap, ahead) => {
    for (let k = 0; k < 12; k++) {
      const at = t0 + k * 500_000 + ahead; const d = orbitDirections(sample(at - ahead), sample(at - ahead - gap), at); const { r, v } = state(at);
      expect(apart(d.nadir, r.map((x) => -x))).toBeLessThan(0.3);
      expect(apart(d.inTrack!, v)).toBeLessThan(0.4);
      expect(apart(d.nadir, d.inTrack!)).toBeCloseTo(90, 6);
      const s = SunBody.getInstance().eci(new Date(at));
      expect(apart(d.sun, [s.x, s.y, s.z])).toBeLessThan(0.4); // the frame of date has turned a third of a degree from J2000
    }
  });
  it('puts the Sun over the equator at an equinox', () => {
    const at = Date.UTC(2026, 2, 20, 14, 46); const [x, y, z] = orbitDirections({ ...sample(t0), utcMs: at }, null, at).sun;
    expect(Math.abs(Math.asin(z)) * DEG).toBeLessThan(0.02); expect(apart([x, y, z], [1, 0, 0])).toBeLessThan(0.02);
  });
  it('gives no direction of flight from one sample, equal samples, time going back or a gap of an orbit', () => {
    const a = sample(t0);
    for (const b of [null, a, sample(t0 + 5_000), sample(t0 - 5_400_000)]) { const d = orbitDirections(a, b, t0); expect(d.inTrack).toBeNull(); expect(apart(d.nadir, state(t0).r.map((x) => -x))).toBeLessThan(0.001); }
  });
});

it('mission time follows the clock of the schedule', () => {
  const sched = { startUtcMs: 5_000_000, rate: 30 };
  expect(missionTimeMs(1_002_000, { utcMs: 1_000_000, missionElapsedS: 90 }, sched)).toBe(5_000_000 + 90_000 + 60_000);
  expect(missionTimeMs(1_002_000, null, sched)).toBeNull();
  expect(missionTimeMs(1_002_000, { utcMs: 1_000_000, missionElapsedS: 0 }, null)).toBe(1_002_000);
  expect(missionTimeMs(1_002_000, { utcMs: 1_000_000, missionElapsedS: 90 }, null)).toBeNull(); // a schedule the ground does not know
});
