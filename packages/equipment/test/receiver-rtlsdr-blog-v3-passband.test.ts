/**
 * Passband edges of the RTL-SDR Blog V3 profile through the whole chain, synthetic noise input only. Tolerance +-1.0 dB
 * at 50, 75 and 90 % of Nyquist for 1.024, 2.048 and 2.4 MS/s: the FIR is fitted within 0.3 dB, the measured edges
 * carry +-0.3 dB noise, and the estimator has its own noise on noise-only input.
 */
import { ReceiverFrontend } from 'rftk/rx-frontend';
import { describe, expect, it } from 'vitest';
import { RTLSDR_BLOG_V3 } from '../src/receivers/rtlsdr-blog-v3';
import { bandMeanDb, bandMedianDb, decodeCu8, psd } from './receiver-helpers';

const NFFT = 4096;

function receiver(gainDb: number, centreHz: number, sampleRateHz: number) {
  return new ReceiverFrontend({
    profile: RTLSDR_BLOG_V3,
    sampleRateHz,
    centreHz,
    gainDb,
    seed: 1,
    reference: { kind: 'dbm', fullScaleDbm: 0 },
  });
}

describe('RTL-SDR Blog V3 passband (synthetic input)', () => {
  it('reproduces the passband edges at three sample rates within 1 dB', () => {
    const table = new Map(RTLSDR_BLOG_V3.passband.map((t) => [t.sampleRateHz, t]));
    for (const rate of [1.024e6, 2.048e6, 2.4e6]) {
      const n = NFFT * 256;
      const y = decodeCu8(receiver(49.6, 1420e6, rate).process(new Float64Array(2 * n)));
      const p = psd(y, NFFT, rate);
      const ny = rate / 2;
      // Reference: mean over +-10 % of Nyquist with the DC region (+-2 %) excluded, as in the measurement.
      const refLin = (10 ** (bandMeanDb(p, rate, -0.1 * ny, -0.02 * ny) / 10) + 10 ** (bandMeanDb(p, rate, 0.02 * ny, 0.1 * ny) / 10)) / 2;
      const ref = 10 * Math.log10(refLin);
      const t = table.get(rate);
      if (t === undefined) throw new Error('missing passband table');
      for (const frac of [0.5, 0.75, 0.9]) {
        const want = t.responseDb[t.fractionOfNyquist.indexOf(frac)] as number;
        for (const sign of [-1, 1]) {
          const c = sign * frac * ny;
          const got = bandMedianDb(p, rate, c - 0.01 * ny, c + 0.01 * ny) - ref;
          expect(Math.abs(got - want), `${rate} ${sign * frac}: ${got.toFixed(2)} vs ${want}`).toBeLessThan(1.0);
        }
      }
    }
  });
});
