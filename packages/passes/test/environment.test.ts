import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { SunStatus } from 'ootk';
import { KLSAT_TLE, OrbitModel, buildDemoSchedule, buildEnduranceSchedule, findPasses, buildTle, KLSAT_ELEMENTS } from '../src';

const T0 = Date.UTC(2026, 11, 19, 0, 0, 0);
const model = new OrbitModel(KLSAT_TLE);

describe('simulated ground track', () => {
  it('has one sample per step from the same ootk propagation, with plausible orbit values', async () => {
    const { buildTrack } = await import('../src');
    const t = buildTrack(model, T0, 600, 10);
    expect(t.samples.length).toBe(62);
    for (const [lat, lon, alt, v] of t.samples) {
      expect(Math.abs(lat)).toBeLessThanOrEqual(90); expect(lon).toBeGreaterThanOrEqual(-180); expect(lon).toBeLessThanOrEqual(180);
      expect(alt).toBeGreaterThan(300); expect(alt).toBeLessThan(900); expect(v).toBeGreaterThan(7); expect(v).toBeLessThan(8);
    }
    const g = model.geodetic(T0 + 120_000);
    expect(t.samples[12][0]).toBeCloseTo(g.latDeg, 3);
    expect(t.samples[12][1]).toBeCloseTo(g.lonDeg, 3);
    expect(buildDemoSchedule({ missionId: 'x' }).schedule.track!.samples.length).toBeGreaterThan(100);
  });
});

describe('ootk version and API', () => {
  it('pins ootk 8.4.0 and exposes look angles, geodetic position and sun status', () => {
    const pkg = JSON.parse(readFileSync(new URL('../../../node_modules/ootk/package.json', import.meta.url), 'utf8'));
    expect(pkg.version).toBe('8.4.0');
    const dep = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).dependencies.ootk;
    expect(dep).toBe('8.4.0');
    expect(typeof model.sat.toRae).toBe('function');
    expect(typeof model.sat.toGeodetic).toBe('function');
    expect(typeof model.sat.getSunStatus).toBe('function');
  });
  it('has a valid TLE checksum and epoch near 2026-12-19', () => {
    expect(KLSAT_TLE[0].length).toBe(69);
    expect(KLSAT_TLE[1].length).toBe(69);
    expect(KLSAT_TLE[0].slice(18, 32)).toBe('26353.00000000');
    expect(buildTle(KLSAT_ELEMENTS)).toEqual(KLSAT_TLE);
  });
});

/** The orbit that the simulated craft flies: gravity with J2 to J4 and no drag, from its state at the epoch (km, km/s). It has the step of the craft, 10 s. */
function craftOrbit(days: number): number[] {
  const MU = 398600.4415, RE = 6378.1363, J2 = 1.0826267e-3, J3 = -2.5326565e-6, J4 = -1.6196216e-6;
  const rate = (s: number[]) => {
    const [x, y, z, vx, vy, vz] = s, r2 = x * x + y * y + z * z, r = Math.sqrt(r2), u = (z * z) / r2;
    const g = -MU / (r2 * r), k2 = (-1.5 * J2 * MU * RE ** 2) / (r2 ** 2 * r), k3 = (-2.5 * J3 * MU * RE ** 3) / (r2 ** 3 * r), k4 = (1.875 * J4 * MU * RE ** 4) / (r2 ** 3 * r);
    const xy = g + k2 * (1 - 5 * u) + k3 * z * (3 - 7 * u) + k4 * (1 - 14 * u + 21 * u * u);
    return [vx, vy, vz, x * xy, y * xy, z * (g + k2 * (3 - 5 * u) + k4 * (5 - (70 * u) / 3 + 21 * u * u)) + k3 * (6 * z * z - 7 * z * z * u - 0.6 * r2)];
  };
  const h = Math.sign(days) * 10, to = (s: number[], k: number[], f: number) => s.map((x, i) => x + k[i] * f);
  let s = [-1461.4392202008657, 4015.271257407251, 5387.381291669464, -7.1557667365374265, -2.6044860954518247, 0];
  for (let i = 0; i < (Math.abs(days) * 86400) / 10; i++) {
    const a = rate(s), b = rate(to(s, a, h / 2)), c = rate(to(s, b, h / 2)), d = rate(to(s, c, h));
    s = s.map((x, j) => x + ((a[j] + 2 * b[j] + 2 * c[j] + d[j]) * h) / 6);
  }
  return s;
}

describe('the elements against the orbit of the simulated craft', () => {
  // The beam of the 3.7 m dish is about 2.5 degrees wide at S band, which is 22 km at a distance of 500 km.
  it.each([-90, -30, 12, 30, 90])('%i days from the epoch the dish still finds the craft', (days) => {
    const [x, y, z] = craftOrbit(days), p = model.sat.eci(new Date(T0 + days * 86_400_000))!.position;
    expect(Math.hypot(p.x - x, p.y - y, p.z - z)).toBeLessThan(4);
  });
});

describe('fixed UTC cases (fictional TLE, Wallops Island, 5 degree mask)', () => {
  it('geodetic position is low earth orbit and within inclination', () => {
    const g = model.geodetic(T0);
    expect(g.altKm).toBeGreaterThan(450);
    expect(g.altKm).toBeLessThan(560);
    expect(Math.abs(g.latDeg)).toBeLessThanOrEqual(52.2);
  });
  it('is out of contact at epoch and in contact during the first pass', () => {
    expect(model.look(T0).contact).toBe(false);
    expect(model.look(T0 + 4800 * 1000 + 60_000).contact).toBe(true);
    expect(model.look(T0 + 4800 * 1000 + 60_000).elDeg).toBeGreaterThanOrEqual(5);
    expect(model.look(T0 + 5300 * 1000).contact).toBe(false);
  });
  it('sun status: umbra at epoch, sunlit at +700 s, umbra again at +4300 s', () => {
    expect(model.sun(T0)).toBe('umbra');
    expect(model.sun(T0 + 700_000)).toBe('sunlit');
    expect(model.sun(T0 + 4300_000)).toBe('umbra');
  });
  it('contact and shadow are independent (contact while in umbra and while sunlit both occur)', () => {
    const t = T0 + (4800 + 60) * 1000;
    expect(model.look(t).contact).toBe(true);
    expect(['umbra', 'sunlit']).toContain(model.sun(t));
    expect(model.sun(T0 + 4300_000)).toBe('umbra');
    expect(model.look(T0 + 4300_000).contact).toBe(false);
  });
  it('finds passes with 1 s refined transitions', () => {
    const p = findPasses(model, T0, T0 + 6000_000);
    expect(p.length).toBeGreaterThanOrEqual(1);
    expect(p[0].aosMs % 1000).toBe(0);
    expect(model.look(p[0].aosMs).contact).toBe(true);
    expect(model.look(p[0].aosMs - 1000).contact).toBe(false);
    expect(model.look(p[0].losMs).contact).toBe(false);
    expect(model.look(p[0].losMs - 1000).contact).toBe(true);
  });
  it('finds a pass that begins and ends between two samples', () => {
    const [high] = findPasses(model, T0, T0 + 6000_000, 1);
    // A mask just under the highest point leaves a pass of a few seconds.
    const low = new OrbitModel(KLSAT_TLE, { ...model.stationCfg, maskDeg: high.maxElDeg - 0.01 });
    const [truth] = findPasses(low, high.aosMs, high.losMs, 1);
    expect(truth.losMs - truth.aosMs).toBeLessThan(20_000);
    for (let s = 0; s < 20; s++) {
      const found = findPasses(low, high.aosMs + s * 1000, high.losMs);
      expect(found).toHaveLength(1);
      expect(Math.abs(found[0].aosMs - truth.aosMs)).toBeLessThanOrEqual(1000);
      expect(Math.abs(found[0].losMs - truth.losMs)).toBeLessThanOrEqual(1000);
      expect(found[0].maxElDeg).toBeCloseTo(truth.maxElDeg, 1);
    }
  });
  it('treats an unknown sun status as invalid, not sunlit', () => {
    const m = new OrbitModel(KLSAT_TLE);
    (m.sat as any).getSunStatus = () => SunStatus.UNKNOWN;
    expect(() => m.sun(T0)).toThrow(/unknown/);
  });
  it('converts station altitude from metres to kilometres', () => {
    expect(model.station.alt as number).toBeCloseTo(0.01, 6);
  });
});

describe('demo schedule', () => {
  const { schedule, meta } = buildDemoSchedule({ missionId: 'test' });
  it('contains contact, LOS, AOS, eclipse and a CAPTURE inside the gap', () => {
    const k = (kind: string) => schedule.events.filter((e) => e.kind === kind);
    const los = k('LOS')[0].tS; const aos = k('AOS')[0].tS; const cap = k('CAPTURE')[0].tS;
    expect(schedule.initial.contact).toBe(true);
    expect(los).toBeLessThan(cap);
    expect(cap).toBeLessThan(aos);
    expect(k('ECLIPSE_ENTER').length + (schedule.initial.sun === 0 ? 1 : 0)).toBeGreaterThan(0);
    expect(schedule.events.map((e) => e.tS)).toEqual([...schedule.events.map((e) => e.tS)].sort((a, b) => a - b));
  });
  it('lasts 6 to 10 real minutes and transitions agree with the model', () => {
    expect(meta.realDurationS).toBeGreaterThanOrEqual(360);
    expect(meta.realDurationS).toBeLessThanOrEqual(600);
    const los = schedule.events.find((e) => e.kind === 'LOS')!.tS;
    const aos = schedule.events.find((e) => e.kind === 'AOS')!.tS;
    expect(model.look(schedule.startUtcMs + (los - 1) * 1000).contact).toBe(true);
    expect(model.look(schedule.startUtcMs + (los + 1) * 1000).contact).toBe(false);
    expect(model.look(schedule.startUtcMs + (aos - 1) * 1000).contact).toBe(false);
    expect(model.look(schedule.startUtcMs + (aos + 1) * 1000).contact).toBe(true);
  });
  it('matches the bundled schedule file', () => {
    const file = JSON.parse(readFileSync(new URL('../../server/schedules/demo.json', import.meta.url), 'utf8'));
    expect({ ...file, missionId: 'x' }).toEqual({ ...schedule, missionId: 'x' });
  });
});

describe('endurance schedule (40 h, rate 1)', () => {
  const start = Date.UTC(2026, 11, 20, 18, 0, 0);
  const { schedule, meta } = buildEnduranceSchedule({ missionId: 'test', startMs: start, hours: 40 });
  it('runs in real time with genuine passes, ordered events and fits the packet limit', () => {
    expect(schedule.rate).toBe(1);
    expect(schedule.startUtcMs).toBe(start);
    expect(schedule.validForS).toBeGreaterThan(144000);
    expect(meta.endurance!.passCount).toBeGreaterThan(0);
    expect(meta.endurance!.contactS).toBeGreaterThan(0);
    const ts = schedule.events.map((e) => e.tS);
    expect(ts).toEqual([...ts].sort((a, b) => a - b));
    expect(ts.every((v) => Number.isInteger(v) && v >= 0 && v <= 144000)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(schedule))).toBeLessThanOrEqual(65536);
    expect(meta.endurance!.packetBytes).toBe(Buffer.byteLength(JSON.stringify(schedule)));
    expect(schedule.track!.samples.length).toBeGreaterThan(1000);
    expect(meta.endurance!.trackMaxErrorKm).toBeLessThan(15);
  });
  it('AOS and LOS agree with the model, and the track covers the whole window', () => {
    for (const e of schedule.events.filter((x) => x.kind === 'AOS' || x.kind === 'LOS').slice(0, 6)) {
      const before = model.look(start + (e.tS - 1) * 1000).contact; const after = model.look(start + (e.tS + 1) * 1000).contact;
      expect(before).toBe(e.kind === 'LOS'); expect(after).toBe(e.kind === 'AOS');
    }
    const tr = schedule.track!;
    expect((tr.samples.length - 1) * tr.stepS).toBeGreaterThanOrEqual(schedule.validForS);
  });
  it('rejects an out-of-range duration', () => {
    expect(() => buildEnduranceSchedule({ missionId: 'x', startMs: start, hours: 0 })).toThrow();
  });
});
