import { describe, expect, it } from 'vitest';
import { RadioLink } from '../src/radioLink';
import recorded from './fixtures/linkPass.json';
import { PASS_CRAFT, PASS_SEED, flyPass, passMeta } from './passHarness';

describe('one whole pass against the recorded link', () => {
  const rows = flyPass((now) => new RadioLink(PASS_CRAFT, PASS_SEED, () => passMeta, now));
  it.each(['upMarginDb', 'carrierDbm', 'pointingErrorDeg'] as const)('%s repeats the record', (key) => {
    rows.forEach((row, i) => {
      const was = recorded[key][i]; const is = row[key];
      if (was === null || is === null) expect(is, `second ${i}`).toBe(was);
      else expect(Math.abs(is / was - 1), `second ${i}`).toBeLessThan(1e-9);
    });
  });

  // The record has the same ground noise at every elevation. The model adds more at a low one, and nothing else.
  it('the noise differs from the record by the ground noise only, and the margin by that noise', () => {
    rows.forEach((row, i) => {
      const wasK = recorded.systemTemperatureK[i]; const isK = row.systemTemperatureK;
      const wasDb = recorded.downMarginDb[i]; const isDb = row.downMarginDb;
      if (wasK === null || isK === null) { expect(isK, `second ${i}`).toBe(wasK); expect(isDb === null, `second ${i}`).toBe(wasDb === null); return; }
      expect(isK - wasK, `second ${i}`).toBeGreaterThan(-1e-6); expect(isK - wasK, `second ${i}`).toBeLessThan(100);
      if (wasDb === null || isDb === null) expect(isDb, `second ${i}`).toBe(wasDb);
      else expect(wasDb - isDb, `second ${i}`).toBeCloseTo(10 * Math.log10(isK / wasK), 6);
    });
  });
});
