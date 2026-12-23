import { describe, expect, it, vi } from 'vitest';
import { S_BAND_LEO_STATION, withoutFading } from '@klgs/station';
import { RadioLink } from '../src/radioLink';
import recorded from './fixtures/linkPass.json';
import { PASS_CRAFT, PASS_SEED, flyPass, passMeta } from './passHarness';

// The record was made with these elements. It stays the measure, so this file flies the same orbit.
vi.mock('@klgs/passes/tle', async (original) => ({
  ...(await original<typeof import('@klgs/passes/tle')>()),
  KLSAT_TLE: ['1 99001U 26001A   26353.00000000  .00000000  00000-0  10000-3 0  9991', '2 99001  51.6000  20.0000 0001000  90.0000   0.0000 15.20000000    14'],
}));

describe('one whole pass against the recorded link', () => {
  // The record is from steady air.
  const rows = flyPass((now) => new RadioLink(PASS_CRAFT, PASS_SEED, () => passMeta, now, undefined, undefined, withoutFading(S_BAND_LEO_STATION)));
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

describe('the same pass with the fading of the station', () => {
  const fly = () => flyPass((now) => new RadioLink(PASS_CRAFT, PASS_SEED, () => passMeta, now));
  const rows = fly();

  it('moves both links around the record by a small fade, and nothing about the dish', () => {
    for (const key of ['carrierDbm', 'upMarginDb'] as const) {
      const fades = rows.flatMap((row, i) => { const is = row[key]; const was = recorded[key][i]; return is === null || was === null ? [] : [is - was]; });
      expect(fades.length, key).toBeGreaterThan(300);
      const rmsDb = Math.sqrt(fades.reduce((sum, f) => sum + f * f, 0) / fades.length);
      expect(rmsDb, key).toBeGreaterThan(0.01); expect(rmsDb, key).toBeLessThan(0.5);
      expect(Math.max(...fades.map(Math.abs)), key).toBeLessThan(2);
    }
    rows.forEach((row, i) => { if (row.pointingErrorDeg !== null) expect(Math.abs(row.pointingErrorDeg - recorded.pointingErrorDeg[i]!), `second ${i}`).toBeLessThan(1e-9); });
  });

  it('repeats for the same seed', () => { expect(fly()).toEqual(rows); });
});
