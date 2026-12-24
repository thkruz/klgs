import { Antenna, type EquipmentContext, type RfCarrier, SignalOrigin } from '@klgs/equipment';
import { describe, expect, it } from 'vitest';
import { pathLoss, rainTiltDeg } from '../src/path';
import { PathEnvironment, type PathEnvironmentConfig, type PathEnvironmentInput, type PathSource } from '../src/path-environment';
import reference from './path-reference.json';

const ctx: EquipmentContext = {
  clock: { runMs: () => 0, nowMs: () => 0 },
  random: () => {
    throw new Error('no random draws expected');
  },
};

/** An invented gas table, not a physical model. */
const gasLossDb = (frequencyHz: number, elevationDeg: number) => (frequencyHz / 1e10) * (2 / (1 + elevationDeg / 10));
const config: PathEnvironmentConfig = { gasLossDb, rainPathFactor: (groundKm) => 1 / (1 + groundKm / 20), rainHeightKm: 3, minElevationDeg: 2 };

const carrier = (over: Partial<Record<keyof RfCarrier, unknown>> = {}) =>
  ({
    signalId: 'c1',
    power: 70,
    frequency: 8.2e9,
    bandwidth: 1e6,
    modulation: 'QPSK',
    fec: '1/2',
    polarization: 'RHCP',
    isDegraded: false,
    origin: SignalOrigin.SATELLITE_TX,
    ...over,
  }) as RfCarrier;

const source = (elDeg: number, over: Partial<PathSource> = {}): PathSource => ({
  id: 'sat',
  kind: 'space',
  direction: { azDeg: 100, elDeg },
  rangeKm: 1500,
  dopplerFactor: 1,
  carriers: [carrier()],
  ...over,
});

describe('path loss', () => {
  it('matches the recorded free space and rain reference', () => {
    let rainRows = 0;
    for (const [frequencyHz, elDeg, rangeKm, rate, tiltDeg, factor, freeSpaceDb, rainDb] of reference.rows) {
      const model = { gasLossDb: () => 0, rainPathFactor: () => factor, rainHeightKm: reference.rainHeightKm, minElevationDeg: reference.minElevationDeg };
      const loss = pathLoss(model, { kind: 'space', direction: { azDeg: 0, elDeg }, rangeKm }, frequencyHz, rate, tiltDeg);
      expect(Math.abs(loss.freeSpaceDb - freeSpaceDb)).toBeLessThanOrEqual(1e-9 * freeSpaceDb);
      expect(Math.abs(loss.rainDb - rainDb)).toBeLessThanOrEqual(1e-9 * rainDb);
      if (rainDb > 0) rainRows++;
    }
    expect(rainRows).toBeGreaterThan(50);
  });

  it('gives the host the ground length and the rate for the rain factor', () => {
    const seen: number[][] = [];
    const model = { ...config, rainPathFactor: (groundKm: number, rate: number) => (seen.push([groundKm, rate]), 0.5) };
    const loss = pathLoss(model, { kind: 'space', direction: { azDeg: 0, elDeg: 30 }, rangeKm: 900 }, 12e9, 20, 45);
    expect(seen).toHaveLength(1);
    expect(seen[0][0]).toBeCloseTo(3 / Math.tan(Math.PI / 6), 6);
    expect(seen[0][1]).toBe(20);
    expect(loss.totalDb).toBeCloseTo(loss.freeSpaceDb + gasLossDb(12e9, 30) + loss.rainDb, 12);
  });

  it('charges a surface path free space and extra loss only', () => {
    const loss = pathLoss(config, { kind: 'surface', direction: { azDeg: 0, elDeg: 0 }, rangeKm: 12, extraLossDb: 3 }, 2.2e9, 50);
    expect([loss.gasDb, loss.rainDb, loss.extraDb]).toEqual([0, 0, 3]);
    expect(loss.totalDb).toBeCloseTo(loss.freeSpaceDb + 3, 12);
  });

  it('evaluates gas and rain no lower than the lowest elevation', () => {
    const at = (elDeg: number) => pathLoss(config, { kind: 'space', direction: { azDeg: 0, elDeg }, rangeKm: 2000 }, 8.2e9, 10);
    expect(at(0.5)).toEqual(at(2));
  });

  it('takes rain as 0 below 1 GHz and refuses it above 55 GHz', () => {
    const at = (frequencyHz: number) => pathLoss(config, { kind: 'space', direction: { azDeg: 0, elDeg: 20 }, rangeKm: 800 }, frequencyHz, 25);
    expect(at(437e6).rainDb).toBe(0);
    expect(() => at(60e9)).toThrow(RangeError);
  });

  it('tilts linear carriers by their skew and circular ones by 45 degrees', () => {
    expect([rainTiltDeg('H', 17), rainTiltDeg('V', 17), rainTiltDeg('LHCP', 17), rainTiltDeg(null, 17), rainTiltDeg(null, 17, 20)]).toEqual([17, 107, 45, 45, 20]);
  });
});

describe('PathEnvironment', () => {
  it('delivers isotropic power at the site and shifts the frequency once', () => {
    const env = new PathEnvironment(ctx, config);
    env.update({ rainRateMmH: 10, sources: [source(20, { dopplerFactor: 1.00001 })] });
    const [arrival] = env.arrivals;
    expect(arrival.sourceId).toBe('sat');
    expect(arrival.direction).toEqual({ azDeg: 100, elDeg: 20 });
    expect(arrival.carrier.power).toBeCloseTo(70 - arrival.loss.totalDb, 12);
    expect(arrival.carrier.frequency).toBeCloseTo(8.2e9 * 1.00001, 3);
    expect(arrival.loss).toEqual(env.pathLoss(source(20), 8.2e9, 45));
    expect(arrival.loss.rainDb).toBeGreaterThan(0);
  });

  it('drops space sources at or below the horizon and keeps surface sources', () => {
    const env = new PathEnvironment(ctx, config);
    env.update({ rainRateMmH: 0, sources: [source(0), source(-3), source(0, { id: 'ground', kind: 'surface', rangeKm: 5 })] });
    expect(env.arrivals.map((a) => a.sourceId)).toEqual(['ground']);
  });

  it('feeds the antenna', () => {
    const env = new PathEnvironment(ctx, config);
    env.update({ rainRateMmH: 5, sources: [source(30)] });
    const antenna = new Antenna(ctx);
    antenna.update({ isLive: true, isLoopback: false, polarizationDeg: 0, rxArrivals: env.arrivals.map((a) => ({ carrier: a.carrier, offAxisDeg: 0 })), txCarriers: [] });
    expect(antenna.rxOutputs[0].power).toBeGreaterThan(env.arrivals[0].carrier.power);
    const noise = antenna.systemNoise(env.noiseInput({ azDeg: 100, elDeg: 30 }, 8.2e9));
    expect(noise.systemK).toBeGreaterThan(0);
  });

  it('holds noise above the lowest elevation and charges the carrier where the dish is', () => {
    const env = new PathEnvironment(ctx, config);
    env.update({ rainRateMmH: 10, sources: [] });
    const low = env.noiseInput({ azDeg: 0, elDeg: 1 }, 8.2e9);
    expect(low.gasAttenuationDb).toBe(gasLossDb(8.2e9, 2));
    expect(low.rainAttenuationDb).not.toBe(low.carrierRainAttenuationDb);
    expect(env.noiseInput({ azDeg: 0, elDeg: -1 }, 8.2e9).carrierRainAttenuationDb).toBe(0);
  });

  it('looks at the same sky from both sides of the zenith', () => {
    const env = new PathEnvironment(ctx, config);
    env.update({ rainRateMmH: 10, sources: [] });
    expect(env.noiseInput({ azDeg: 0, elDeg: 90.5 }, 8.2e9)).toEqual(env.noiseInput({ azDeg: 180, elDeg: 89.5 }, 8.2e9));
  });

  it('charges the uplink the target path, its pointing and its frame rotation', () => {
    const env = new PathEnvironment(ctx, config);
    env.update({ rainRateMmH: 10, sources: [] });
    const tx = [carrier({ polarization: 'H', rotation: 30, origin: SignalOrigin.ANTENNA_TX })];
    const target = { id: 'sat', direction: { azDeg: 10, elDeg: 25 }, rangeKm: 1200, dopplerFactor: 0.99999, extraLossDb: 1, rotationShiftDeg: 7, pointingLossDb: () => 11 };
    const [up] = env.uplink(tx, target);
    const loss = env.pathLoss({ ...target, kind: 'space' }, 8.2e9, 30);
    expect(up.power).toBeCloseTo(70 - loss.totalDb - 11, 12);
    expect(up.frequency).toBeCloseTo(8.2e9 * 0.99999, 3);
    expect(up.rotation).toBe(23);
    expect(tx[0].rotation).toBe(30);
    expect(env.uplink(tx, { ...target, direction: { azDeg: 10, elDeg: 0 } })).toEqual([]);
  });

  it('gives the same numbers after a save and restore in the middle of a run', () => {
    const steps: PathEnvironmentInput[] = Array.from({ length: 20 }, (_, i) => ({ rainRateMmH: (i % 7) * 4, sources: [source(i * 3 - 6, { rangeKm: 2500 - i * 50 })] }));
    const read = (env: PathEnvironment) => ({
      arrivals: env.arrivals,
      noise: env.noiseInput({ azDeg: 0, elDeg: 15 }, 8.2e9),
      up: env.uplink([carrier()], { id: 'sat', direction: { azDeg: 0, elDeg: 15 }, rangeKm: 1000, dopplerFactor: 1, pointingLossDb: () => 0 }),
    });
    const through = new PathEnvironment(ctx, config);
    let resumed = new PathEnvironment(ctx, config);
    steps.forEach((step, i) => {
      through.update(step);
      resumed.update(step);
      if (i === 9) {
        const saved = JSON.parse(JSON.stringify(resumed.snapshot()));
        const before = read(resumed);
        resumed = new PathEnvironment(ctx, config, saved);
        expect(read(resumed).noise).toEqual(before.noise);
        expect(read(resumed).up).toEqual(before.up);
        resumed.restore(saved);
      } else {
        expect(read(resumed)).toEqual(read(through));
      }
    });
    expect(through.snapshot()).toEqual(resumed.snapshot());
  });
});
