import { describe, expect, it } from 'vitest';
import { Satellite, calcGmst } from 'ootk';
import { DEFAULT_GROUND_RADIO, advance, frameChance, geometry, linkState, parseCraftRadio, parseCraftState, rotate, seededRandom, separationDeg } from '../src';
import type { CraftRadio, CraftState, LinkGeometry } from '../src';

const craft: CraftRadio = {
  downlink: { frequencyHz: 2.245e9, powerW: 1, bitRateBps: 1e6, requiredEbN0Db: 6 },
  uplink: { frequencyHz: 2.067e9, systemTemperatureK: 500, bitRateBps: 32000, requiredEbN0Db: 11 }, lineLossDb: 1,
  antennas: [{ boresight: [0, 0, 1], peakGainDbi: 6, beamwidthDeg: 90, floorGainDbi: -12 }, { boresight: [0, 0, -1], peakGainDbi: 6, beamwidthDeg: 90, floorGainDbi: -12 }],
};
const at = (o: Partial<LinkGeometry> = {}): LinkGeometry => ({ azDeg: 10, elDeg: 40, rangeKm: 1500, dopplerFactor: 1, toStationBody: [0, 0, 1], ...o });
const on = { azDeg: 10, elDeg: 40 };
const T0 = Date.UTC(2026, 11, 19, 3);
/** Inertial position from an equatorial longitude, a radius and a height above the equator plane. */
const over = (lonDeg: number, r: number, utcMs = T0): [number, number, number] => {
  const a = calcGmst(new Date(utcMs)).gmst + (lonDeg * Math.PI) / 180; return [r * Math.cos(a), r * Math.sin(a), 0];
};
const state = (rKm: [number, number, number], vKmS: [number, number, number] = [0, 0, 0]): CraftState =>
  ({ utcMs: T0, rate: 1, linkMode: 'MISSION', transmitting: true, rKm, vKmS, q: [0, 0, 0, 1] });
const RE = 6378.137;

describe('link budget, against rftk values', () => {
  // rftk ff072e4: apertureGainDbi, freeSpacePathLossDb, carrierToNoiseDensityDbHz, ebN0Db, dishPointingLossDb with the default station.
  const s = linkState(craft, DEFAULT_GROUND_RADIO, at(), on);
  it('downlink at 1500 km on the beam', () => {
    expect(s.down!.carrierDbw).toBeCloseTo(-123.2954, 2); expect(s.down!.cn0DbHz).toBeCloseTo(83.5429, 2); expect(s.down!.ebN0Db).toBeCloseTo(23.5429, 2);
    expect(s.down!.marginDb).toBeCloseTo(17.5429, 2);
  });
  it('uplink at 1500 km on the beam', () => {
    expect(s.up!.carrierDbw).toBeCloseTo(-112.7954, 2); expect(s.up!.cn0DbHz).toBeCloseTo(88.8141, 2); expect(s.up!.ebN0Db).toBeCloseTo(43.7626, 2);
  });
  it('pointing half a degree and one degree off', () => {
    for (const [off, loss] of [[0.5, 0.4700], [1, 1.8801]]) {
      const p = linkState(craft, DEFAULT_GROUND_RADIO, at(), { azDeg: 10, elDeg: 40 + off });
      expect(p.pointingErrorDeg).toBeCloseTo(off, 9); expect(s.down!.carrierDbw - p.down!.carrierDbw).toBeCloseTo(loss, 3);
    }
  });
});

describe('link rules', () => {
  const state0 = (g: LinkGeometry) => linkState(craft, DEFAULT_GROUND_RADIO, g, { azDeg: g.azDeg, elDeg: g.elDeg });
  it('loses 6.02 dB per doubled distance', () => {
    expect(state0(at()).down!.carrierDbw - state0(at({ rangeKm: 3000 })).down!.carrierDbw).toBeCloseTo(20 * Math.log10(2), 9);
  });
  it('uses the better antenna, 3 dB down at half the beamwidth, and the floor between the two', () => {
    const h = Math.SQRT1_2;
    expect(state0(at()).antenna).toMatchObject({ index: 0, offAxisDeg: 0, gainDbi: 6 });
    expect(state0(at({ toStationBody: [0, 0, -1] })).antenna.index).toBe(1);
    expect(state0(at({ toStationBody: [h, 0, h] })).antenna.gainDbi).toBeCloseTo(6 - 10 * Math.log10(2), 9);
    expect(state0(at({ toStationBody: [1, 0, 0] })).antenna.gainDbi).toBe(-12);
  });
  it('passes nothing below the horizon or through equipment that is off', () => {
    const below = state0(at({ elDeg: -0.1 })); expect([below.visible, below.down, below.up]).toEqual([false, null, null]);
    const off = linkState(craft, { ...DEFAULT_GROUND_RADIO, receive: null }, at(), on); expect(off.down).toBeNull(); expect(off.up).not.toBeNull();
    expect(linkState(craft, { ...DEFAULT_GROUND_RADIO, transmit: null }, at(), on).up).toBeNull();
  });
});

describe('geometry', () => {
  const site = { latDeg: 0, lonDeg: 0, altM: 0 };
  it('overhead: elevation 90, range is the height, and the station lies toward the Earth', () => {
    const g = geometry(state(over(0, RE + 500)), site); const [x, y] = over(0, 1);
    expect(g.elDeg).toBeCloseTo(90, 4); expect(g.rangeKm).toBeCloseTo(500, 6);
    expect(g.toStationBody[0]).toBeCloseTo(-x, 9); expect(g.toStationBody[1]).toBeCloseTo(-y, 9); expect(g.toStationBody[2]).toBeCloseTo(0, 9);
  });
  it('10 degrees east along the equator matches the triangle', () => {
    const r = RE + 500; const c = Math.cos(Math.PI / 18); const g = geometry(state(over(10, r)), site);
    expect(g.azDeg).toBeCloseTo(90, 6); expect(g.rangeKm).toBeCloseTo(Math.sqrt(RE * RE + r * r - 2 * RE * r * c), 6);
    expect(g.elDeg).toBeCloseTo((Math.atan2(c - RE / r, Math.sin(Math.PI / 18)) * 180) / Math.PI, 6);
  });
  it('Doppler follows the change of range over time and is positive on approach', () => {
    const wallops = { latDeg: 37.94, lonDeg: -75.46, altM: 10 };
    const v: [number, number, number] = [1.2, -7.1, 1.9]; const s = state([1500, -5200, 4100], v);
    const range = (dt: number) => geometry({ ...s, utcMs: T0 + dt * 1000, rKm: s.rKm.map((r, i) => r + v[i] * dt) as never }, wallops).rangeKm;
    const rate = (range(0.5) - range(-0.5)) / 1;
    expect(geometry(s, wallops).dopplerFactor - 1).toBeCloseTo(-rate / 299792.458, 9); expect(Math.abs(rate)).toBeGreaterThan(1);
    expect(geometry(state(over(20, RE + 500), over(-70, 7.6)), site).dopplerFactor).toBeGreaterThan(1);
  });
  it('turns the station direction into body axes', () => {
    const q = [0, 0, Math.SQRT1_2, Math.SQRT1_2]; // body x points along inertial y
    rotate(q, [1, 0, 0]).forEach((x, i) => expect(x).toBeCloseTo(i === 1 ? 1 : 0, 9));
    const s = { ...state(over(0, RE + 500)), q: q as never }; const g = geometry(s, site); const [x, y] = over(0, 1);
    expect(g.toStationBody[0]).toBeCloseTo(-y, 9); expect(g.toStationBody[1]).toBeCloseTo(x, 9);
  });
  it('measures angles on the sky, not in azimuth', () => {
    expect(separationDeg({ azDeg: 0, elDeg: 89 }, { azDeg: 180, elDeg: 89 })).toBeCloseTo(2, 9);
    expect(separationDeg({ azDeg: 359.5, elDeg: 0 }, { azDeg: 0.5, elDeg: 0 })).toBeCloseTo(1, 9);
  });
  it('bridges 12 mission seconds within 0.1 km of SGP4', () => {
    const sat = new Satellite({ tle1: '1 25544U 98067A   26352.50000000  .00010000  00000-0  18000-3 0  9990' as never, tle2: '2 25544  51.6400 100.0000 0005000  90.0000 270.0000 15.50000000000010' as never });
    const p = (t: number) => { const e = sat.eci(new Date(T0 + t * 1000))!; return { r: [e.position.x, e.position.y, e.position.z], v: [e.velocity.x, e.velocity.y, e.velocity.z] }; };
    const a = p(0); const b = p(12); const m = advance(state(a.r as never, a.v as never), 12);
    expect(Math.hypot(...m.rKm.map((x, i) => x - b.r[i]))).toBeLessThan(0.1); expect(m.utcMs).toBe(T0 + 12000);
  });
});

describe('frames', () => {
  const d = (marginDb: number) => ({ carrierDbw: 0, cn0DbHz: 0, ebN0Db: 0, marginDb });
  it('goes from useless to clean around the threshold', () => {
    expect(frameChance(null)).toBe(0); expect(frameChance(d(0))).toBe(0.5); expect(frameChance(d(-2))).toBeLessThan(0.001); expect(frameChance(d(3))).toBeGreaterThan(0.9999);
  });
  it('repeats for a seed, differs between seeds and is uniform', () => {
    const run = (seed: string, n = 5) => { const r = seededRandom(seed); return Array.from({ length: n }, r); };
    expect(run('a')).toEqual(run('a')); expect(run('a')).not.toEqual(run('b'));
    const x = run('mission', 20000); expect(x.reduce((p, c) => p + c) / x.length).toBeCloseTo(0.5, 1); expect(x.filter((v) => v < 0.1).length / x.length).toBeCloseTo(0.1, 1);
  });
});

describe('messages', () => {
  it('accepts both carrier limits and a lossless line', () => {
    const radio = {
      ...craft, lineLossDb: 0,
      downlink: { ...craft.downlink, frequencyHz: 100e6 },
      uplink: { ...craft.uplink, frequencyHz: 50e9 },
    };
    expect(parseCraftRadio(radio)).toEqual(radio);
  });
  it('refuses radios and states that make no sense', () => {
    expect(parseCraftRadio(craft)).toEqual(craft);
    for (const bad of [undefined, {}, { ...craft, antennas: [] }, { ...craft, lineLossDb: -1 }, { ...craft, downlink: { ...craft.downlink, powerW: 0 } }, { ...craft, downlink: { ...craft.downlink, frequencyHz: 2e12 } }, { ...craft, uplink: { ...craft.uplink, frequencyHz: 1 } }, { ...craft, antennas: [{ ...craft.antennas[0], boresight: [0, 0, 2] }] }, { ...craft, antennas: [{ ...craft.antennas[0], beamwidthDeg: 1e-300 }] }]) expect(parseCraftRadio(bad)).toBeNull();
    const slow = { ...craft, downlink: { ...craft.downlink, lowBitRateBps: 125000 } };
    expect(parseCraftRadio(slow)).toEqual(slow); expect(parseCraftRadio({ ...slow, downlink: { ...slow.downlink, lowBitRateBps: 0 } })).toBeNull();
    const low = { ...state([7000, 0, 0]), downlinkBitRateBps: 125000 };
    expect(parseCraftState(low)).toEqual(low); expect(parseCraftState({ ...low, downlinkBitRateBps: -1 })).toBeNull();
    const s = state([7000, 0, 0]); expect(parseCraftState(s)).toEqual(s);
    for (const bad of [null, { ...s, rKm: [0, 0, 0] }, { ...s, q: [0, 0, 0, 0] }, { ...s, rate: 0 }, { ...s, utcMs: 'x' }, { ...s, linkMode: 'X' }, { ...s, vKmS: [1, 2] }]) expect(parseCraftState(bad)).toBeNull();
  });
});
