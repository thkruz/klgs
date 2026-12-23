import { type EquipmentContext, type RfCarrier, randomStreams, SignalOrigin } from '@klgs/equipment';
import { scintillationFadeP618 } from 'rftk';
import { describe, expect, it } from 'vitest';
import { PathEnvironment, type PathEnvironmentConfig, type PathEnvironmentSaved, type PathSource } from '../src/path-environment';
import { PathFading, type PathFadingConfig } from '../src/path-fading';

function rig(seed = 1) {
  const time = { ms: 0 };
  const random = randomStreams(seed);
  const names: string[] = [];
  const ctx: EquipmentContext = {
    clock: { runMs: () => time.ms, nowMs: () => 0 },
    random: (name) => {
      names.push(name);
      return random(name);
    },
  };
  return { ctx, time, random, names };
}

const fading: PathFadingConfig = { stationId: 'gs1', antenna: { diameterM: 3.7, efficiency: 0.6 }, nWet: 60, windSpeedMS: 8 };
const base: PathEnvironmentConfig = { gasLossDb: () => 0.5, rainPathFactor: () => 0.5, rainHeightKm: 3, minElevationDeg: 2 };
const config: PathEnvironmentConfig = { ...base, fading };

const carrier = (frequency = 12e9) =>
  ({ signalId: `c${frequency}`, power: 70, frequency, bandwidth: 1e6, modulation: 'QPSK', fec: '1/2', polarization: 'RHCP', isDegraded: false, origin: SignalOrigin.SATELLITE_TX }) as RfCarrier;

const source = (id = 'sat', elDeg = 20, frequencies = [12e9], kind: 'space' | 'surface' = 'space'): PathSource => ({
  id,
  kind,
  direction: { azDeg: 100, elDeg },
  rangeKm: 1500,
  dopplerFactor: 1,
  carriers: frequencies.map(carrier),
});

const rftk = (frequencyGHz: number, elevationDeg: number) =>
  scintillationFadeP618({ frequencyGHz, elevationDeg, antennaDiameterM: 3.7, antennaEfficiency: 0.6, nWet: 60, percent: 1 });

const target = { id: 'sat', direction: { azDeg: 100, elDeg: 20 }, rangeKm: 1500, dopplerFactor: 1, pointingLossDb: () => 0.25 };

/** Runs one path with a wind that makes tau 1 s, and gives the statistics of the fade in units of rftk's sigma. */
function statistics(seed: number, elevationDeg: number, frequencyHz: number, dtS: number, samples: number) {
  const { ctx, time } = rig(seed);
  const windSpeedMS = Math.sqrt((299792458 / frequencyHz) * rftk(frequencyHz / 1e9, elevationDeg).effectivePathLengthM);
  const paths = new PathFading(ctx, { ...fading, windSpeedMS });
  const sigma = rftk(frequencyHz / 1e9, elevationDeg).sigmaDb;
  const values = new Float64Array(samples);
  for (let i = 0; i < samples; i++) {
    time.ms = i * dtS * 1000;
    values[i] = paths.step('sat', frequencyHz, elevationDeg) / sigma;
  }
  const lag = Math.round(1 / dtS);
  let sum = 0;
  for (const v of values) sum += v;
  const mean = sum / samples;
  let variance = 0;
  let product = 0;
  for (let i = 0; i < samples; i++) {
    const v = (values[i] as number) - mean;
    variance += v * v;
    if (i >= lag) product += v * ((values[i - lag] as number) - mean);
  }
  return { mean, sd: Math.sqrt(variance / samples), atTau: product / (samples - lag) / (variance / samples) };
}

describe('PathFading statistics', () => {
  it.each([
    [1, 10, 12e9, 0.1, 400_000],
    [2, 45, 30e9, 0.1, 400_000],
    [3, 10, 30e9, 1, 60_000],
    [4, 45, 12e9, 1, 60_000],
  ])('has rftk sigma, no bias and a 1/e correlation at tau (seed %d, %d deg, %d Hz, %d s steps)', (seed, elDeg, frequencyHz, dtS, samples) => {
    const { mean, sd, atTau } = statistics(seed, elDeg, frequencyHz, dtS, samples);
    console.info(`fading ${elDeg} deg ${frequencyHz / 1e9} GHz dt ${dtS} s: sd/sigma ${sd.toFixed(4)} mean/sigma ${mean.toFixed(4)} acf(tau) ${atTau.toFixed(4)}`);
    expect(Math.abs(sd - 1)).toBeLessThan(0.03);
    expect(Math.abs(mean)).toBeLessThan(0.02);
    expect(Math.abs(atTau - Math.exp(-1))).toBeLessThan(0.03);
  });

  it('flutters more at low elevation and less with a larger dish', () => {
    const paths = new PathFading(rig().ctx, fading);
    expect(paths.sigmaDb(12e9, 10)).toBeGreaterThan(paths.sigmaDb(12e9, 45));
    const big = new PathFading(rig().ctx, { ...fading, antenna: { diameterM: 9, efficiency: 0.6 } });
    expect(big.sigmaDb(12e9, 10)).toBeLessThan(paths.sigmaDb(12e9, 10));
  });

  it('takes tau from the wavelength of the first carrier and the path length', () => {
    const paths = new PathFading(rig().ctx, fading);
    paths.step('sat', 12e9, 20);
    paths.step('sat', 14e9, 20);
    const saved = paths.snapshot().sat;
    expect(saved?.referenceHz).toBe(12e9);
    expect(saved?.tauS).toBeCloseTo(Math.sqrt((299792458 / 12e9) * rftk(12, 20).effectivePathLengthM) / 8, 12);
  });
});

describe('PathFading in PathEnvironment', () => {
  it('moves all carriers of a source together, each by its own sigma, uplink included', () => {
    const { ctx, time } = rig();
    const env = new PathEnvironment(ctx, config);
    for (let i = 0; i < 20; i++) {
      time.ms = i * 300;
      env.update({ rainRateMmH: 0, sources: [source('sat', 20, [11e9, 12e9])] });
      const [a, b] = env.arrivals.map((arrival) => arrival.fadeDb as number) as [number, number];
      expect(a / rftk(11, 20).sigmaDb).toBeCloseTo(b / rftk(12, 20).sigmaDb, 10);
      const [sent] = env.uplink([carrier(14e9)], target);
      const loss = env.pathLoss(source(), 14e9).totalDb;
      const up = 70 - loss - 0.25 - (sent?.power as number);
      expect(up / rftk(14, 20).sigmaDb).toBeCloseTo(a / rftk(11, 20).sigmaDb, 10);
    }
  });

  it('fades two sources and two stations independently', () => {
    const { ctx, time } = rig();
    const env = new PathEnvironment(ctx, config);
    const other = new PathEnvironment(ctx, { ...base, fading: { ...fading, stationId: 'gs2' } });
    let ab = 0;
    let ac = 0;
    const n = 5000;
    for (let i = 0; i < n; i++) {
      time.ms = i * 20_000;
      const sources = [source('a'), source('b')];
      env.update({ rainRateMmH: 0, sources });
      other.update({ rainRateMmH: 0, sources });
      const sigma = rftk(12, 20).sigmaDb;
      const a = (env.arrivals[0]?.fadeDb as number) / sigma;
      ab += (a * (env.arrivals[1]?.fadeDb as number)) / sigma;
      ac += (a * (other.arrivals[0]?.fadeDb as number)) / sigma;
    }
    expect(Math.abs(ab / n)).toBeLessThan(0.05);
    expect(Math.abs(ac / n)).toBeLessThan(0.05);
  });

  it('applies the fade to carrier power only, reads it per path, and leaves surface paths and noise alone', () => {
    const { ctx } = rig();
    const env = new PathEnvironment(ctx, config);
    const off = new PathEnvironment(rig().ctx, base);
    const sources = [source('sat'), source('tower', 0, [12e9], 'surface')];
    env.update({ rainRateMmH: 5, sources });
    off.update({ rainRateMmH: 5, sources });
    const [sat, tower] = env.arrivals;
    expect(sat?.fadeDb).not.toBe(0);
    expect(sat?.carrier.power).toBe((off.arrivals[0]?.carrier.power as number) - (sat?.fadeDb as number));
    expect(sat?.loss).toEqual(off.arrivals[0]?.loss);
    expect(tower).toEqual(off.arrivals[1]);
    expect(env.fadeDb('sat', 12e9, 20)).toBe(sat?.fadeDb);
    expect(env.fadeDb('tower', 12e9, 0)).toBeUndefined();
    expect(env.noiseInput({ azDeg: 100, elDeg: 20 }, 12e9)).toEqual(off.noiseInput({ azDeg: 100, elDeg: 20 }, 12e9));
  });

  it('draws nothing and changes no number without a fading config', () => {
    const { ctx, names } = rig();
    const env = new PathEnvironment(ctx, base);
    env.update({ rainRateMmH: 5, sources: [source()] });
    const [sent] = env.uplink([carrier(14e9)], target);
    const loss = env.pathLoss(source(), 14e9).totalDb;
    expect(sent?.power).toBe(70 - loss - 0.25);
    expect(env.arrivals[0]?.carrier.power).toBe(70 - env.pathLoss(source(), 12e9).totalDb);
    expect(env.arrivals[0]).not.toHaveProperty('fadeDb');
    expect(env.fadeDb('sat', 12e9, 20)).toBeUndefined();
    expect(env.snapshot()).toEqual({ rainRateMmH: 5 });
    expect(names).toEqual([]);
  });

  it('holds the method range at its edges and follows the frequency law below 4 GHz', () => {
    const paths = new PathFading(rig().ctx, fading);
    expect(paths.sigmaDb(12e9, 1)).toBe(rftk(12, 5).sigmaDb);
    expect(paths.sigmaDb(2.2e9, 20)).toBeCloseTo(rftk(4, 20).sigmaDb * (2.2 / 4) ** (7 / 12), 12);
    expect(paths.sigmaDb(2.2e9, 1)).toBeGreaterThan(0);
    expect(paths.sigmaDb(55e9, 20)).toBeGreaterThan(0);
    expect(() => paths.step('sat', 56e9, 20)).toThrow();
    const env = new PathEnvironment(rig().ctx, config);
    expect(() => env.update({ rainRateMmH: 0, sources: [source('low', 0.1, [1.5e9])] })).not.toThrow();
    expect(env.arrivals[0]?.fadeDb).not.toBe(0);
  });

  it('multiplies the fade by the authored scale', () => {
    const one = new PathFading(rig().ctx, fading);
    const three = new PathFading(rig().ctx, { ...fading, scale: 3 });
    expect(three.step('sat', 12e9, 20)).toBeCloseTo(3 * one.step('sat', 12e9, 20), 12);
    expect(() => new PathFading(rig().ctx, { ...fading, windSpeedMS: 0 })).toThrow(RangeError);
  });

  it('continues from a snapshot and loads one without fading state', () => {
    const run = (env: PathEnvironment) => {
      env.update({ rainRateMmH: 1, sources: [source('a'), source('b', 8)] });
      return { down: env.arrivals.map((a) => [a.fadeDb, a.carrier.power]), up: env.uplink([carrier(14e9)], { ...target, id: 'a' }) };
    };
    const first = rig();
    const through = new PathEnvironment(first.ctx, config);
    for (let i = 0; i < 10; i++) {
      first.time.ms = i * 250;
      run(through);
    }
    const saved = JSON.parse(JSON.stringify({ env: through.snapshot(), streams: first.random.snapshot() }));
    const second = rig();
    second.time.ms = first.time.ms;
    second.random.restore(saved.streams);
    const resumed = new PathEnvironment(second.ctx, config, saved.env as PathEnvironmentSaved);
    for (let i = 10; i < 20; i++) {
      first.time.ms = second.time.ms = i * 250;
      expect(run(resumed)).toEqual(run(through));
    }
    const old = new PathEnvironment(rig().ctx, config, { rainRateMmH: 1 });
    expect(old.snapshot()).toEqual({ rainRateMmH: 1, fading: {} });
    expect(run(old).down).toHaveLength(2);
  });

  it('forgets a path unseen for longer than ten tau and starts it fresh', () => {
    const { ctx, time } = rig();
    const env = new PathEnvironment(ctx, config);
    env.update({ rainRateMmH: 0, sources: [source('gone')] });
    const tauMs = (env.snapshot().fading?.gone?.tauS as number) * 1000;
    time.ms = 9.9 * tauMs;
    env.update({ rainRateMmH: 0, sources: [] });
    expect(Object.keys(env.snapshot().fading ?? {})).toEqual(['gone']);
    time.ms = 10.1 * tauMs;
    env.update({ rainRateMmH: 0, sources: [] });
    expect(env.snapshot().fading).toEqual({});
    env.update({ rainRateMmH: 0, sources: [source('gone', 20, [14e9])] });
    expect(env.snapshot().fading?.gone?.referenceHz).toBe(14e9);
    for (let i = 0; i < 1000; i++) {
      time.ms += 20_000;
      env.update({ rainRateMmH: 0, sources: [source(`pass-${i}`)] });
    }
    expect(Object.keys(env.snapshot().fading ?? {})).toHaveLength(1);
  });
});

describe('several dishes at one station', () => {
  const small = { diameterM: 1.2, efficiency: 0.6 }; const large = { diameterM: 9, efficiency: 0.6 };
  const { antenna: _, ...shared } = fading;
  it('they see the same fade, the larger one less of it, on the way down and up', () => {
    const { ctx } = rig();
    const env = new PathEnvironment(ctx, { ...base, fading: shared }); const sigma = new PathFading(rig().ctx, shared);
    const fades = [small, large].map((antenna) => { env.update({ rainRateMmH: 0, sources: [source('sat', 20, [12e9])], antenna }); return env.arrivals[0].fadeDb!; });
    expect(Math.abs(fades[1])).toBeLessThan(Math.abs(fades[0]));
    expect(fades[1] / fades[0]).toBeCloseTo(sigma.sigmaDb(12e9, 20, large) / sigma.sigmaDb(12e9, 20, small), 12);
    const up = [small, large].map((antenna) => env.uplink([carrier(14e9)], { ...target, id: 'sat', antenna })[0].power as number);
    const at = target.direction.elDeg;
    expect(up[1] - up[0]).toBeCloseTo(env.fadeDb('sat', 14e9, at, small)! - env.fadeDb('sat', 14e9, at, large)!, 9);
  });
  it('a call without a dish throws when the config has none either', () => {
    const env = new PathEnvironment(rig().ctx, { ...base, fading: shared });
    expect(() => env.update({ rainRateMmH: 0, sources: [source('sat', 20, [12e9])] })).toThrow(/needs the dish/u);
  });
});
