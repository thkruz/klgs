import { describe, expect, it } from 'vitest';
import { galacticNoiseK } from '../src/noise';

describe('galactic noise', () => {
  it('is the fit of ITU-R P.372 up to 100 MHz', () => {
    // Fa = 52 - 23 log f: 29 dB at 10 MHz and 6 dB at 100 MHz, above 290 K
    expect(galacticNoiseK(10e6)).toBeCloseTo(290 * 10 ** 2.9, 6);
    expect(galacticNoiseK(100e6)).toBeCloseTo(290 * 10 ** 0.6, 6);
  });

  it('goes on from there with f^-2.75, without a step', () => {
    expect(galacticNoiseK(100e6 + 1)).toBeCloseTo(galacticNoiseK(100e6), 3);
    expect(galacticNoiseK(1000e6)).toBeCloseTo(galacticNoiseK(100e6) * 10 ** -2.75, 9);
    expect([145, 435, 1500, 2200, 4000, 12000].map((f) => Number(galacticNoiseK(f * 1e6).toFixed(3)))).toEqual([415.562, 20.256, 0.673, 0.235, 0.045, 0.002]);
  });

  it('is inside the measured sky at 408 MHz', () => {
    // The 408 MHz all-sky map (Remazeilles et al. 2015) has 11.4 K at its coldest and 34 K on average, with the 2.7 K of the cosmic background
    expect(galacticNoiseK(408e6) + 2.725).toBeGreaterThan(11.4);
    expect(galacticNoiseK(408e6) + 2.725).toBeLessThan(34);
  });
});
