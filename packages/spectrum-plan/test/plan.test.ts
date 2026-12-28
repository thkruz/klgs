import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CODES, planSpectrum, readSpectrumPlan, SpectrumPlanError } from '../src';
import type { SpectrumPlan } from '../src';

const MHZ = 1e6;
/** C-band, one or more channels of 36 MHz, all horizontal up and vertical down unless said otherwise. */
const channel = (id: string, at = 0, o: object = {}) => ({
  id, from: 'up', to: 'down', receiveHz: 6e9 + at * MHZ, sendHz: 3.775e9 + at * MHZ, bandwidthHz: 36 * MHZ, receivePolarization: 'H', sendPolarization: 'V',
  sfdDbwM2: -85, amplifier: 'twta', gainMode: 'alc', alcOboDb: 4, alcRangeDb: 20, ...o,
});
const satellite = (id: string, lonDeg: number, channels = [channel('c1')], o: object = {}) => ({
  id, lonDeg, repeater: { version: 1, sides: { up: { toward: 'ground', gOverTDbK: 0 }, down: { toward: 'ground', eirpDbw: 38 } }, channels }, ...o,
});
const dish = (id: string, o: object = {}) => ({
  id, latDeg: 40, lonDeg: -90, diameterM: 7.3, transmitGainDbi: 51.5, receiveGainDbi: 47.4, systemTemperatureK: 100, pattern: 'itu-r-f.699-9', crossPolarIsolationDb: 30, ...o,
});
const carrier = (id: string, sat: string, o: object = {}) => ({ id, satellite: sat, channel: 'c1', bandwidthHz: 10 * MHZ, sendingDish: 'big', receivingDish: 'big', uplinkEirpDbw: 70, requiredCniDb: 8, ...o });
const input = (o: object) => ({ format: 'klgs-spectrum-plan/1', satellites: [], dishes: [dish('big')], carriers: [], ...o });
const run = (o: object): SpectrumPlan => planSpectrum(readSpectrumPlan(input(o)));
const errors = (p: SpectrumPlan) => p.findings.filter((f) => f.severity === 'error');
const up = (p: SpectrumPlan) => Object.fromEntries(p.assignments.map((a) => [a.id, a.uplinkHz === null ? null : (a.uplinkHz - 6e9) / MHZ]));

const five = {
  satellites: [satellite('A', -100), satellite('B', -97), satellite('C', -94), satellite('D', -91), satellite('E', -91)],
  carriers: ['A', 'B', 'C', 'D', 'E'].map((s) => carrier(`${s}1`, s)),
};

describe('assignment', () => {
  it('accepts a carrier exactly at the required quality', () => {
    const plan = (requiredCniDb: number) => run({ satellites: [satellite('A', -91)], carriers: [carrier('A1', 'A', { requiredCniDb })] });
    const available = plan(8).assignments[0]!.cniDb!;
    expect(errors(plan(available))).toEqual([]);
    expect(plan(available + 0.01).findings.map((f) => f.code)).toContain('quality-below-required');
  });

  it('gives five satellites on one band a valid plan, the same each time, and splits two at one position', () => {
    const a = run(five), b = run(five);
    expect(a).toEqual(b); expect(errors(a)).toEqual([]);
    // Neighbors three degrees away use the same frequency again. Only the two at one position need different ones.
    expect(up(a)).toEqual({ A1: -13, B1: -13, C1: -13, D1: -13, E1: -3 });
    for (const x of a.assignments) { expect(x.downlinkHz! - x.uplinkHz!).toBe(-2.225e9); expect(x.cniDb).toBeGreaterThan(8); }
  });

  it('moves nothing when a satellite comes at the end', () => {
    const before = run(five), after = run({ satellites: [...five.satellites, satellite('F', -91)], carriers: [carrier('F1', 'F'), ...five.carriers] });
    expect(after.assignments.slice(0, 5).map((x) => x.uplinkHz)).toEqual(before.assignments.map((x) => x.uplinkHz));
    expect(up(after).F1).toBe(7);
  });

  it('takes fixed frequencies first and never moves them', () => {
    const p = run({ ...five, carriers: [carrier('A0', 'A'), ...five.carriers, carrier('A2', 'A', { downlinkHz: 3.775e9 - 10 * MHZ })] });
    expect(up(p)).toMatchObject({ A2: -10, A0: 0, A1: 10 }); expect(p.assignments.find((x) => x.id === 'A2')!.fixed).toBe(true); expect(errors(p)).toEqual([]);
  });

  it('keeps a small dish off the frequencies of a neighbor that it cannot tell apart', () => {
    const small = dish('small', { diameterM: 1.2, transmitGainDbi: 35, receiveGainDbi: 31.7 });
    const two = (o: object) => run({ dishes: [dish('big'), small], satellites: [satellite('A', -100), satellite('B', -98)], carriers: [carrier('A1', 'A'), carrier('B1', 'B', { requiredCniDb: 5, ...o })] });
    expect(up(two({}))).toEqual({ A1: -13, B1: -13 });
    const p = two({ receivingDish: 'small' });
    expect(up(p)).toEqual({ A1: -13, B1: -3 }); expect(errors(p)).toEqual([]);
  });

  it('takes a place that overlaps a distant neighbor only in part, if that is good enough', () => {
    // 30 MHz in a channel of 36: over the fixed 10 MHz of the neighbor at the bottom, or at the top with 4 MHz in common.
    const pattern = (_: number, hz: number) => (hz > 5e9 ? 0 : 47.4 - 12);
    const place = (requiredCniDb: number) => run({
      satellites: [satellite('A', -100), satellite('B', -97)], dishes: [dish('big', { pattern })],
      carriers: [carrier('A1', 'A', { uplinkHz: 5.987e9 }), carrier('B1', 'B', { bandwidthHz: 30 * MHZ, requiredCniDb })],
    });
    expect(up(place(0)).B1).toBe(-3); expect(up(place(12.5)).B1).toBe(3); expect(errors(place(12.5))).toEqual([]);
  });

  it('names a dish whose gain does not fit its size', () => {
    expect(() => run({ satellites: [satellite('A', -100), satellite('B', -97)], dishes: [dish('big', { receiveGainDbi: 20 })], carriers: [carrier('A1', 'A'), carrier('B1', 'B')] })).toThrow(/^dishes\.big\.pattern: /u);
  });

  it('assigns a carrier of the satellite itself inside its band, around the channels of a neighbor at the same position', () => {
    const beacon = { id: 'beacon', direction: 'down', betweenHz: [3.79e9, 3.8e9], bandwidthHz: 1 * MHZ, polarization: 'V', eirpDbw: 10 };
    const p = run({ satellites: [satellite('A', -91), satellite('B', -91, [], { ownCarriers: [beacon] })], carriers: [carrier('A1', 'A', { downlinkHz: 3.787e9 })] });
    expect(p.assignments.find((x) => x.id === 'B:beacon')).toMatchObject({ channel: null, uplinkHz: null, downlinkHz: 3.7925e9, fixed: false });
  });

  it('follows a channel that turns the band over', () => {
    const p = run({ satellites: [satellite('A', -91, [channel('c1', 0, { inverted: true })])], carriers: [carrier('A1', 'A', { downlinkHz: 3.788e9 }), carrier('A2', 'A')] });
    expect(p.assignments.map((x) => [x.uplinkHz! - 6e9, x.downlinkHz! - 3.775e9])).toEqual([[-13 * MHZ, 13 * MHZ], [-3 * MHZ, 3 * MHZ]]); expect(errors(p)).toEqual([]);
  });
});

describe('quality', () => {
  // One carrier over a satellite straight overhead: 35,786.0 km. Worked out here with 20 log(4 pi d f / c) and k = 1.380649e-23.
  const path = (hz: number) => 20 * Math.log10((4 * Math.PI * 35_786_000 * hz) / 299_792_458);
  const kDb = 10 * Math.log10(1.380649e-23), lin = (x: number) => 10 ** (x / 10);
  const overhead = dish('big', { latDeg: 0, lonDeg: 0 }), at = { satellites: [satellite('A', 0)], dishes: [overhead] };

  it('adds up both hops of one carrier', () => {
    const q = run({ ...at, carriers: [carrier('A1', 'A', { uplinkEirpDbw: 60, uplinkHz: 6e9 })] }).assignments[0]!.cniDb!;
    const bw = 70, cnUp = 60 - path(6e9) - kDb - bw;
    // The satellite sends 4 dB under full power. Received noise takes its share: 36 MHz of it against a carrier of 10 MHz.
    const share = 1 / (1 + 3.6 / lin(cnUp)), cnDown = 38 - 4 + 10 * Math.log10(share) - path(3.775e9) + 47.4 - 20 - kDb - bw;
    expect(q).toBeCloseTo(-10 * Math.log10(1 / lin(cnUp) + 1 / lin(cnDown)), 2);
  });

  it('adds the opposite polarization of the same satellite with the isolation of the dish, on both hops', () => {
    const sats = [satellite('A', 0, [channel('c1'), channel('c2', 0, { receivePolarization: 'V', sendPolarization: 'H' })])];
    const both = (o: object) => run({ satellites: sats, dishes: [dish('big', { latDeg: 0, lonDeg: 0, ...o })], carriers: [carrier('A1', 'A', { uplinkHz: 6e9 }), carrier('A2', 'A', { channel: 'c2', uplinkHz: 6e9 })] });
    const alone = run({ ...at, carriers: [carrier('A1', 'A', { uplinkHz: 6e9 })] }).assignments[0]!.cniDb!;
    const p = both({ crossPolarIsolationDb: 30 }); expect(errors(p)).toEqual([]);
    // Both carriers are equal, so C/I is 30 dB on each hop. The leak also takes a thousandth of the amplifier.
    expect(p.assignments[0]!.cniDb).toBeCloseTo(-10 * Math.log10(1 / lin(alone) + 2e-3), 1);
    const unknown = both({ crossPolarIsolationDb: null });
    expect(unknown.assignments[0]!.cniDb).toBeCloseTo(alone, 6); expect(unknown.findings).toMatchObject([{ code: 'isolation-not-known', severity: 'not-checked', values: { isolation: 'polarization', dish: 'big' } }]);
  });

  it('fades the interference together with the carrier, but only from the same direction', () => {
    const pattern = (_: number, hz: number) => (hz > 5e9 ? 0 : 47.4 - 20);
    const cOverI = (satellites: object[], other: object, downlinkLossDb: number) => {
      const get = (carriers: object[]) => run({ satellites, dishes: [dish('big', { latDeg: 0, lonDeg: 0, crossPolarIsolationDb: 20, pattern })], carriers }).assignments.find((x) => x.id === 'A1')!.cniDb!;
      const wanted = carrier('A1', 'A', { uplinkHz: 6e9, downlinkLossDb });
      return -10 * Math.log10(1 / lin(get([wanted, other])) - 1 / lin(get([wanted])));
    };
    const cross = [satellite('A', 0, [channel('c1'), channel('c2', 100, { sendHz: 3.775e9, sendPolarization: 'H' })])];
    const same = (loss: number) => cOverI(cross, carrier('A2', 'A', { channel: 'c2', downlinkHz: 3.775e9 }), loss);
    expect(same(0)).toBeCloseTo(20, 1); expect(same(6)).toBeCloseTo(20, 1);
    const apart = (loss: number) => cOverI([satellite('A', 0), satellite('B', 3)], carrier('B1', 'B', { uplinkHz: 6e9 }), loss);
    expect(apart(0) - apart(6)).toBeCloseTo(6, 1);
  });

  it('hears a neighbor through the pattern that the caller gives', () => {
    const sats = [satellite('A', -1), satellite('B', 1)], carriers = [carrier('A1', 'A', { uplinkHz: 6e9 }), carrier('B1', 'B', { uplinkHz: 6e9 })];
    const seen: number[] = [], pattern = (off: number, hz: number) => { seen.push(off); return hz > 5e9 ? 51.5 - 25 : 47.4 - 20; };
    const p = run({ satellites: sats, dishes: [dish('big', { latDeg: 0, lonDeg: 0, pattern })], carriers });
    const alone = run({ satellites: [sats[0]], dishes: [dish('big', { latDeg: 0, lonDeg: 0 })], carriers: [carriers[0]] }).assignments[0]!.cniDb!;
    // C/I 25 dB up and 20 dB down. The neighbor also takes a 300th of the amplifier, 0.014 dB.
    expect(p.assignments[0]!.cniDb).toBeCloseTo(-10 * Math.log10(1 / lin(alone) + lin(-25) + lin(-20)), 1);
    // Two degrees at the center of the Earth, seen from its surface: 2 atan(r sin 1 / (r cos 1 - R)).
    for (const off of seen) expect(off).toBeCloseTo((2 * Math.atan2(42164.137 * Math.sin(Math.PI / 180), 42164.137 * Math.cos(Math.PI / 180) - 6378.137) * 180) / Math.PI, 3);
  });
});

describe('findings', () => {
  const one = (p: SpectrumPlan, code: keyof typeof CODES) => { const f = p.findings.filter((x) => x.code === code); expect(f).toHaveLength(1); return f[0]!; };

  it('reports two fixed frequencies that overlap, with a move that works', () => {
    const sats = [satellite('A', -91), satellite('B', -91)], fixed = [carrier('A1', 'A', { uplinkHz: 6e9 }), carrier('B1', 'B', { uplinkHz: 6.004e9 })];
    const f = one(run({ satellites: sats, carriers: fixed }), 'carrier-overlap');
    expect(f).toMatchObject({ severity: 'error', satellites: ['A', 'B'], carriers: ['A1', 'B1'], values: { direction: 'up', lowHz: 5.999e9, highHz: 6.005e9 }, fix: { kind: 'move', id: 'B1', uplinkHz: 5.987e9 + 0 * MHZ } });
    const again = run({ satellites: sats, carriers: [fixed[0], carrier('B1', 'B', { uplinkHz: (f.fix as { uplinkHz: number }).uplinkHz })] });
    expect(errors(again)).toEqual([]);
  });

  it('reports a full channel and offers another one', () => {
    const p = run({ satellites: [satellite('A', -91, [channel('c1'), channel('c2', 40)])], carriers: [1, 2, 3, 4].map((n) => carrier(`A${n}`, 'A')) });
    expect(one(p, 'no-free-slot')).toMatchObject({ carriers: ['A4'], fix: { kind: 'move', channel: 'c2', uplinkHz: 6.027e9 } }); expect(p.assignments).toHaveLength(3);
  });

  it('reports a weak carrier and how much power it needs', () => {
    const weak = (uplinkEirpDbw: number) => run({ satellites: [satellite('A', -91)], carriers: [carrier('A1', 'A', { uplinkEirpDbw })] });
    const f = one(weak(45), 'quality-below-required'), { byDb } = f.fix as { byDb: number };
    expect(f.fix).toMatchObject({ kind: 'raise-power', id: 'A1' }); expect(f.values.shortfallDb).toBeGreaterThan(0);
    expect(errors(weak(45 + byDb))).toEqual([]); expect(errors(weak(44 + byDb))).toHaveLength(1);
  });

  it('reports channels of one satellite that overlap, a frequency outside its channel and a satellite under the horizon', () => {
    const p = run({ satellites: [satellite('A', -91, [channel('c1'), channel('c2', 30)]), satellite('Z', 90)], carriers: [carrier('A1', 'A', { uplinkHz: 5.985e9 }), carrier('Z1', 'Z')] });
    expect(one(run({ satellites: [satellite('A', -91, [channel('c1'), channel('c2', 30, { receivePolarization: 'V' })])] }), 'channel-overlap').values.direction).toBe('down');
    expect(p.findings.filter((f) => f.code === 'channel-overlap')).toHaveLength(2);
    expect(one(p, 'outside-channel')).toMatchObject({ carriers: ['A1'], fix: { kind: 'move', uplinkHz: 5.987e9 } }); expect(one(p, 'below-horizon')).toMatchObject({ carriers: ['Z1'], values: { dish: 'big' } });
  });

  it.each([['partly', 5.985e9], ['completely', 5.9e9]])('gives no quality to a carrier that is %s outside its channel', (_, uplinkHz) => {
    const p = run({ satellites: [satellite('A', -91)], carriers: [carrier('A1', 'A', { uplinkHz }), carrier('A2', 'A')] });
    expect(p.findings).toMatchObject([{ code: 'outside-channel', carriers: ['A1'], fix: { kind: 'move', id: 'A1' } }]);
    expect(p.assignments).toMatchObject([{ id: 'A1', uplinkHz, cniDb: null }, { id: 'A2' }]); expect(p.assignments[1]!.cniDb).toBeGreaterThan(8);
  });

  it('keeps moving craft that one dish sees together apart, and only those', () => {
    const craft = (id: string) => ({ id, moving: true, ownCarriers: [{ id: 'tm', direction: 'down', frequencyHz: 2.245e9, bandwidthHz: MHZ, polarization: 'RHCP', eirpDbw: 0 }] });
    const satellites = [craft('X'), craft('Y'), craft('Z')];
    expect(run({ satellites }).findings).toEqual([]);
    expect(one(run({ satellites, simultaneous: [['Z', 'X']] }), 'carrier-overlap')).toMatchObject({ carriers: ['X:tm', 'Z:tm'], fix: null });
  });

  it('does not judge a relay channel, but keeps its frequencies', () => {
    const file = JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/relays/klsat-relay-1.json'), 'utf8'));
    const { id, from, to } = file.repeater.channels[0];
    const p = run({ satellites: [file], carriers: [carrier('fwd', file.id, { channel: id, bandwidthHz: 1e5, receivingDish: null })] });
    expect([from, to]).toEqual(['ground', 'space']); expect(p.assignments).toHaveLength(1);
    expect(p.findings).toMatchObject([{ code: 'quality-not-calculated', values: { reason: 'toward-spacecraft' } }]);
  });
});

describe('coordination', () => {
  const pair = (deg: number, limits: object) => run({ satellites: [satellite('A', -91), satellite('B', -91 - deg)], carriers: [carrier('A1', 'A'), carrier('B1', 'B')], limits });
  // An example of rules, not a table of real ones.
  const arcs = [{ lowHz: 5.9e9, highHz: 6.1e9, arcDeg: 7 }, { lowHz: 3.7e9, highHz: 3.8e9, arcDeg: 7 }];
  const codes = (p: SpectrumPlan) => p.findings.map((f) => f.code);

  it('goes by the arc, up to and including its end, and does not call it an error', () => {
    const p = pair(7, { coordinationArcs: arcs });
    expect(codes(p)).toEqual(['within-coordination-arc']); expect(p.findings[0]).toMatchObject({ severity: 'coordinate', satellites: ['A', 'B'], values: { separationDeg: 7, arcDeg: 7 } });
    expect(codes(pair(8, { coordinationArcs: arcs }))).toEqual([]);
  });
  it('goes by the noise rise outside the arc', () => {
    const rise = pair(8, { coordinationArcs: arcs, noiseRisePercent: 0 }).findings[0]!.values.noiseRisePercent as number;
    expect(rise).toBeGreaterThan(0);
    expect(codes(pair(8, { coordinationArcs: arcs, noiseRisePercent: rise }))).toEqual([]);
    expect(codes(pair(8, { coordinationArcs: arcs, noiseRisePercent: rise * 0.9 }))).toEqual(['noise-rise-above-limit']); expect(codes(pair(8, { coordinationArcs: arcs, noiseRisePercent: rise * 1.1 }))).toEqual([]);
  });
  it('says so when it has a limit for the noise rise and no carrier to work it out with', () => {
    const empty = (limits: object) => codes(run({ satellites: [satellite('A', -91), satellite('B', -99)], limits: { coordinationArcs: arcs, ...limits } }));
    expect(empty({ noiseRisePercent: 6 })).toEqual(['coordination-not-checked']); expect(empty({})).toEqual([]);
  });
  it('says so when it has no limit', () => { expect(codes(pair(3, {}))).toEqual(['coordination-not-checked']); });
});

describe('an uncoordinated satellite', () => {
  const rogue = satellite('R', -92, [channel('c1')], { uncoordinated: true });
  const loud = carrier('R1', 'R', { uplinkHz: 5.987e9, uplinkEirpDbw: 85 });
  it('can move to a partial overlap with an uncoordinated carrier when quality permits', () => {
    // A 27 MHz interferer leaves only 9 MHz clear for the 10 MHz carrier.
    const p = run({
      satellites: [rogue, satellite('A', -91)], limits: { coLocatedDeg: 1 },
      carriers: [{ ...loud, bandwidthHz: 27 * MHZ, uplinkHz: 5.9955e9 }, carrier('A1', 'A', { requiredCniDb: 15 })],
    });
    expect(p.findings).toMatchObject([{
      code: 'uncoordinated-interference', values: { stillWorks: false }, fix: { kind: 'move', id: 'A1', uplinkHz: 6.013e9 },
    }]);
  });

  it('moves nothing and is no error, but its damage is reported with a way out', () => {
    const quiet = run({ satellites: [satellite('A', -91)], carriers: [carrier('A1', 'A')] });
    const p = run({ satellites: [rogue, satellite('A', -91)], carriers: [loud, carrier('A1', 'A')] });
    expect(p.assignments.find((x) => x.id === 'A1')).toEqual(quiet.assignments[0]); expect(errors(p)).toEqual([]);
    expect(p.findings).toMatchObject([{ code: 'uncoordinated-interference', severity: 'damage', satellites: ['R', 'A'], values: { stillWorks: false }, fix: { kind: 'move', id: 'A1', uplinkHz: 5.997e9 } }]);
  });
  const codes = (p: SpectrumPlan) => p.findings.map((f) => [f.code, f.satellites, f.carriers, f.values.reason ?? f.values.isolation]);
  const beacon = (o: object = {}) => ({ id: 'b', direction: 'down', frequencyHz: 3.762e9, bandwidthHz: MHZ, polarization: 'H', eirpDbw: 20, ...o });
  const near = { dishes: [dish('big', { crossPolarIsolationDb: null })] };
  it('says so when it cannot judge the interference, once for each two satellites and dish', () => {
    const intruder = (id: string) => ({ id, lonDeg: -91, uncoordinated: true, ownCarriers: [beacon(), beacon({ id: 'b2', frequencyHz: 3.764e9 })] });
    const p = run({ ...near, satellites: [satellite('A', -91), intruder('R'), intruder('S')], carriers: [carrier('A1', 'A'), carrier('A2', 'A')] });
    expect(codes(p)).toEqual([['isolation-not-known', ['A', 'R'], ['A1', 'R:b'], 'polarization'], ['isolation-not-known', ['A', 'S'], ['A1', 'S:b'], 'polarization']]);
    // The same gap inside the plan does not hide that of the intruder.
    const ours = [satellite('A', -91), satellite('B', -91, [channel('c1', 0, { receivePolarization: 'V', sendPolarization: 'H' })])];
    const q = run({ ...near, satellites: [...ours, intruder('R')], carriers: [carrier('A1', 'A'), carrier('B1', 'B')] });
    expect(codes(q).filter((f) => f[0] === 'isolation-not-known').map((f) => f[1])).toEqual([['A', 'B'], ['A', 'R']]);
  });
  it.each<[string, object, object, string]>([
    ['its uplink comes from a dish that is not given', rogue, { sendingDish: null }, 'dish-not-given'],
    ['its dish cannot see it', { ...rogue, lonDeg: 90 }, {}, 'below-horizon'],
  ])('says so when %s', (_, r, o, reason) => {
    const p = run({ satellites: [satellite('A', -91), r], carriers: [carrier('A1', 'A'), { ...loud, ...o }] });
    expect(p.findings.filter((f) => f.severity === 'not-checked')).toMatchObject([{ code: 'uncoordinated-not-calculated', satellites: ['R', 'A'], carriers: ['R1', 'A1'], values: { reason } }]);
  });
  it('says so when it moves, or when it covers a carrier that has no quality', () => {
    const moving = { id: 'R', moving: true, uncoordinated: true, ownCarriers: [beacon({ polarization: 'V' })] };
    expect(codes(run({ satellites: [satellite('A', -91), moving], carriers: [carrier('A1', 'A')], simultaneous: [['A', 'R']] }))).toEqual([['uncoordinated-not-calculated', ['R', 'A'], ['R:b', 'A1'], 'satellite-moves']]);
    const own = (id: string, o: object = {}) => ({ id, lonDeg: -91, ownCarriers: [beacon()], ...o });
    expect(codes(run({ satellites: [own('A'), own('R', { uncoordinated: true })] }))).toEqual([['uncoordinated-not-calculated', ['R', 'A'], ['R:b', 'A:b'], 'carrier-without-quality']]);
  });

  it('needs fixed frequencies', () => { expect(() => run({ satellites: [rogue], carriers: [carrier('R1', 'R')] })).toThrow('carriers[0]: must have a fixed frequency'); });
});

describe('the reader', () => {
  it.each<[string, string, object]>([
    ['a misspelt field', 'carriers[0].uplinkHZ', { carriers: [{ ...carrier('A1', 'A'), uplinkHZ: 1 }] }],
    ['an unknown satellite', 'carriers[0].satellite', { carriers: [carrier('A1', 'B')] }],
    ['an unknown channel', 'carriers[0].channel', { carriers: [carrier('A1', 'A', { channel: 'c9' })] }],
    ['an unknown dish', 'carriers[0].receivingDish', { carriers: [carrier('A1', 'A', { receivingDish: 'x' })] }],
    ['both frequencies', 'carriers[0]', { carriers: [carrier('A1', 'A', { uplinkHz: 6e9, downlinkHz: 3.775e9 })] }],
    ['the same id twice', 'carriers', { carriers: [carrier('A1', 'A'), carrier('A1', 'A')] }],
    ['a wrong repeater', 'satellites[0].repeater.channels[0].bandwidthHz', { satellites: [satellite('A', 0, [channel('c1', 0, { bandwidthHz: 'x' })])] }],
    ['neither a place nor a movement', 'satellites[0]', { satellites: [{ id: 'A' }] }],
    ['a pair at rest', 'simultaneous[0]', { satellites: [satellite('A', 0), satellite('B', 9)], simultaneous: [['A', 'B']] }],
    ['another format', 'format', { format: 'x' }],
  ])('refuses %s', (_, field, o) => {
    let e: unknown; try { run({ satellites: [satellite('A', -91)], ...o }); } catch (x) { e = x; }
    expect(e).toBeInstanceOf(SpectrumPlanError); expect((e as SpectrumPlanError).field).toBe(field);
  });
});
