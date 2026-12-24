/**
 * Literal copies of the profile data and structure checks of both receiver profiles, so that a changed or dropped value
 * fails. A deliberate change to a profile changes this file too.
 */
import type { ReceiverProfile } from 'rftk/rx-frontend';
import { describe, expect, it } from 'vitest';
import { HACKRF_ONE } from '../src/receivers/hackrf-one';
import { RTLSDR_BLOG_V3 as RTL } from '../src/receivers/rtlsdr-blog-v3';

function rising(v: readonly number[]): void {
  expect(v.length).toBeGreaterThan(0);
  for (let i = 1; i < v.length; i++) expect(v[i] as number, `index ${i}`).toBeGreaterThan(v[i - 1] as number);
}

describe.each<[string, ReceiverProfile]>([
  ['RTL-SDR Blog V3', RTL],
  ['HackRF One', HACKRF_ONE],
])('%s profile structure', (_name, p) => {
  it('has equal axis and row lengths and rising axes', () => {
    rising(p.gainStepsDb);
    expect(p.receiverFloorDbfsHz).toHaveLength(p.gainStepsDb.length);
    if (p.measuredGainDb) expect(p.measuredGainDb).toHaveLength(p.gainStepsDb.length);
    rising(p.passband.map((t) => t.sampleRateHz));
    for (const t of p.passband) {
      rising(t.fractionOfNyquist);
      expect(t.responseDb).toHaveLength(t.fractionOfNyquist.length);
    }
    if (p.frequencyResponse) {
      rising(p.frequencyResponse.mhz);
      expect(p.frequencyResponse.db).toHaveLength(p.frequencyResponse.mhz.length);
    }
    if (p.ownNoise) {
      rising(p.ownNoise.mhz);
      rising(p.ownNoise.gainDb);
      expect(p.ownNoise.floorDbfsHz).toHaveLength(p.ownNoise.mhz.length);
      for (const row of p.ownNoise.floorDbfsHz) expect(row).toHaveLength(p.ownNoise.gainDb.length);
    }
    for (const s of p.fixedSpurs ?? []) rising(s.heightOverFloorDb.map((h) => h.gainDb));
  });
});

describe('RTL-SDR Blog V3 profile values', () => {
  it('gain', () => {
    expect(RTL.gainStepsDb).toEqual([
      0.0, 0.9, 1.4, 2.7, 3.7, 7.7, 8.7, 12.5, 14.4, 15.7, 16.6, 19.7, 20.7, 22.9, 25.4, 28.0, 29.7, 32.8, 33.8, 36.4, 37.2,
      38.6, 40.2, 42.1, 43.4, 43.9, 44.5, 48.0, 49.6,
    ]);
    expect(RTL.measuredGainDb).toEqual([
      0.0, 3.59, 4.63, 8.28, 9.93, 12.83, 14.22, 16.25, 17.66, 19.29, 20.75, 23.42, 24.88, 27.4, 28.74, 31.47, 32.81, 35.65,
      37.1, 39.07, 40.54, 41.78, 43.11, 44.39, 45.66, 48.03, 48.03, 49.99, 49.96,
    ]);
    expect(RTL.nominalFullScaleDbmAtZeroGain).toBeCloseTo(-19.5, 9);
  });

  it('frequency response', () => {
    expect(RTL.frequencyResponse).toEqual({
      referenceMhz: 100,
      mhz: [30, 50, 72, 100, 120, 146, 200, 222, 250, 300, 340],
      db: [-3.65, -4.7, 0.34, 0, -0.67, -0.87, 1.07, 1.8, 3.14, 3.93, 3.81],
    });
  });

  it('own noise', () => {
    expect(RTL.ownNoise?.mhz).toEqual([30, 50, 72.8, 100, 146, 222, 315, 435, 446, 868, 915, 1090, 1420, 1575, 1700]);
    expect(RTL.ownNoise?.gainDb).toEqual([16.25, 23.42, 31.47, 39.07, 44.39, 49.96]);
    expect(RTL.ownNoise?.floorDbfsHz).toEqual([
      [-107.13, -106.05, -103.96, -100.95, -97.27, -97.24],
      [-107.66, -107.14, -105.84, -103.33, -100.24, -99.37],
      [-107.7, -107.17, -105.47, -102.13, -98.55, -96.47],
      [-107.79, -107.39, -106.04, -103.07, -99.84, -97.27],
      [-107.85, -107.52, -106.37, -103.7, -100.75, -98.02],
      [-107.82, -107.37, -105.67, -102.16, -98.8, -95.64],
      [-107.86, -107.44, -105.55, -101.67, -97.99, -94.59],
      [-107.87, -107.46, -105.57, -101.71, -97.97, -94.54],
      [-107.88, -107.48, -105.62, -101.79, -98.13, -94.83],
      [-107.89, -107.51, -105.75, -103.19, -100.99, -99],
      [-107.9, -107.53, -105.8, -103.46, -101.43, -99.45],
      [-107.92, -107.6, -106.17, -104.46, -102.83, -100.88],
      [-107.97, -107.75, -106.9, -105.77, -104.21, -102.98],
      [-107.96, -107.77, -107.04, -106.13, -104.72, -103.92],
      [-107.97, -107.78, -107.14, -106.39, -105.13, -104.47],
    ]);
    expect(RTL.ownNoise?.flatDbfsHz).toBe(-108);
    expect(RTL.adcFloorDbfsHz).toBe(-108);
    expect(RTL.adcInputNoiseLsbRms).toBe(0.323);
  });

  it('spurs', () => {
    const spurs = (RTL.fixedSpurs ?? []).map((s) => [
      s.rfHz,
      s.belowRange,
      s.aboveRange,
      s.heightOverFloorDb.map((h) => h.gainDb),
      s.heightOverFloorDb.map((h) => h.db),
    ]);
    expect(spurs).toEqual([
      [446.4003e6, 'extrapolate', 'hold', [16.25, 23.42, 31.47, 39.07, 44.39, 49.96], [8.8, 14.8, 21.2, 25.4, 27.7, 30]],
      [445.5027e6, 'extrapolate', 'hold', [23.42, 31.47, 39.07, 44.39, 49.96], [9.1, 15.1, 19.1, 21.3, 23.6]],
      [1419.5115e6, 'hold', 'extrapolate', [16.25, 23.42, 31.47, 39.07, 44.39], [12, 11.7, 10.3, 9.3, 8]],
      [1699.2e6, 'absent', 'hold', [44.39, 49.96], [13.5, 9.3]],
    ]);
    expect(RTL.directSpurs).toEqual({ offsetFractionOfSampleRate: [-0.125, 0.125], powerDbfs: -74.3 });
  });

  it('passband, clip and DC offset', () => {
    const fractionOfNyquist = [0, 0.1, 0.25, 0.5, 0.75, 0.9, 0.98, 1];
    expect(RTL.passband).toEqual([
      { sampleRateHz: 1.024e6, fractionOfNyquist, responseDb: [0, 0, -0.425, -0.175, -0.265, -1.885, -2.67, -2.866] },
      { sampleRateHz: 2.048e6, fractionOfNyquist, responseDb: [0, 0, -0.395, -0.205, -0.665, -3.045, -4.09, -4.351] },
      { sampleRateHz: 2.4e6, fractionOfNyquist, responseDb: [0, 0, -0.38, -0.22, -1.025, -3.89, -5.21, -5.54] },
    ]);
    expect([RTL.adcClipLevel, RTL.adcClipLevelBroadband]).toEqual([1.17, 0.9]);
    expect(RTL.dcOffsetLsb).toEqual({ i: -0.102, q: -0.102 });
  });

  it('clock and ranges', () => {
    expect(RTL.clock).toEqual({
      offsetPpm: 1,
      drift: [
        { amplitudePpm: 0.3, periodS: 1800 },
        { amplitudePpm: 0.15, periodS: 660 },
        { amplitudePpm: 0.05, periodS: 170 },
      ],
    });
    expect(RTL.tunerRangeHz).toEqual([24e6, 1766e6]);
    expect(RTL.directRangeHz).toEqual([0.5e6, 24e6]);
    expect(RTL.adcClockHz).toBe(28.8e6);
    expect([RTL.minSampleRateHz, RTL.maxSampleRateHz]).toEqual([225001, 3.2e6]);
    expect(RTL.directFullScaleDbm).toBe(-30);
  });
});

describe('HackRF One profile values', () => {
  it('gain, clock and ranges', () => {
    expect(HACKRF_ONE.gainStepsDb).toEqual(Array.from({ length: 32 }, (_, i) => 2 * i));
    expect(HACKRF_ONE.clock).toEqual({ offsetPpm: 0, drift: [] });
    expect(HACKRF_ONE.tunerRangeHz).toEqual([1e6, 6e9]);
    expect(HACKRF_ONE.directRangeHz).toBeNull();
    expect([HACKRF_ONE.minSampleRateHz, HACKRF_ONE.maxSampleRateHz]).toEqual([2e6, 20e6]);
  });
});
