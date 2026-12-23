import { describe, expect, it } from 'vitest';
import { RadioLink } from '../src/radioLink';
import recorded from './fixtures/linkPass.json';
import { PASS_CRAFT, PASS_SEED, flyPass, passMeta } from './passHarness';

describe('one whole pass against the recorded link', () => {
  const rows = flyPass((now) => new RadioLink(PASS_CRAFT, PASS_SEED, () => passMeta, now));
  it.each(['downMarginDb', 'upMarginDb', 'carrierDbm', 'pointingErrorDeg', 'systemTemperatureK'] as const)('%s repeats the record', (key) => {
    rows.forEach((row, i) => {
      const was = recorded[key][i]; const is = row[key];
      if (was === null || is === null) expect(is, `second ${i}`).toBe(was);
      else expect(Math.abs(is / was - 1), `second ${i}`).toBeLessThan(1e-9);
    });
  });
});
