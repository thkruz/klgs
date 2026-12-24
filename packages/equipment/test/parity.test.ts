import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { bucScript, type Driver, gpsdoScript, hpaScript, omtScript } from './parity-scripts';
import { bucDriver, gpsdoDriver, hpaDriver, omtDriver } from './rigs';

const modules: [string, (d: Driver) => unknown[], () => Driver][] = [
  ['gpsdo', gpsdoScript, gpsdoDriver],
  ['buc', bucScript, bucDriver],
  ['hpa', hpaScript, hpaDriver],
  ['omt', omtScript, omtDriver],
];

/** Numbers to 1 part in 1e9, everything else exactly. */
function expectSame(actual: unknown, expected: unknown, path: string): void {
  if (typeof expected === 'number' && typeof actual === 'number') {
    const limit = 1e-9 * Math.max(Math.abs(expected), 1e-12);
    if (Math.abs(actual - expected) > limit) expect.fail(`${path}: ${actual} is not ${expected}`);
  } else if (expected !== null && typeof expected === 'object') {
    const a = (actual ?? {}) as Record<string, unknown>;
    const keys = new Set([...Object.keys(expected), ...Object.keys(a)]);
    for (const key of keys) expectSame(a[key], (expected as Record<string, unknown>)[key], `${path}.${key}`);
  } else {
    expect(actual, path).toBe(expected);
  }
}

/**
 * GPSDO samples 33 to 39 follow the last power on with the GNSS switch up. The original never looked for satellites
 * again; fixed here, so the unit finds them and locks. Asserts the corrected values, then puts back the recorded
 * ones for the fields that follow from them.
 */
function checkReacquisition(actual: any[]): (recorded: any[]) => void {
  return (recorded) => {
    // [satellites, lock duration s]
    const corrected = [[9, 0], [9, 5], [9, 10], [8, 910], [8, 940], [8, 970], [8, 1000]];
    corrected.forEach(([satellites, lockDuration], n) => {
      const [now, was] = [actual[33 + n], recorded[33 + n]];
      expect(now.state).toMatchObject({ gnssSignalPresent: true, isLocked: true, satelliteCount: satellites, utcAccuracy: 30, lockDuration });
      expect(now.state.frequencyAccuracy).toBeCloseTo(0.12005960838869, 9);
      expect(now.y * 1e11).toBeCloseTo(0.12005960838869, 9);
      expect(now.alarms).toBe(0);
      // Operating hours count only while locked: 5 s per stability tick.
      expect(now.state.operatingHours - was.state.operatingHours).toBeCloseTo(lockDuration / 3600, 9);
      for (const key of ['gnssSignalPresent', 'isLocked', 'satelliteCount', 'utcAccuracy', 'lockDuration', 'frequencyAccuracy', 'operatingHours']) now.state[key] = was.state[key];
      now.y = was.y;
      now.alarms = was.alarms;
    });
  };
}

/**
 * GPSDO samples 21 to 25 are in the holdover of a signal outage, and 21 to 30 follow it. The original stayed locked
 * through the outage and counted a second holdover on from the first; both fixed here. Asserts the corrected values,
 * then puts back the recorded ones.
 */
function checkOutageHoldover(actual: any[], recorded: any[]): void {
  // Seconds in the second holdover.
  [3, 6, 9, 15, 21, 21, 21, 21, 21, 21].forEach((holdoverDuration, n) => {
    const [now, was] = [actual[21 + n], recorded[21 + n]];
    expect(now.state.holdoverDuration).toBe(holdoverDuration);
    now.state.holdoverDuration = was.state.holdoverDuration;
    if (!was.state.isLocked || !was.state.isInHoldover) return;
    expect(now.state).toMatchObject({ isLocked: false, lockDuration: 0 });
    expect(now.alarms).toBe(was.alarms + 1); // gpsdo.not-locked
    for (const key of ['isLocked', 'lockDuration']) now.state[key] = was.state[key];
    now.alarms = was.alarms;
  });
}

/**
 * BUC samples 27 to 31 follow a staged 72 degrees C on the way to 112. The heating curve that the original wrote as its
 * past had no lower limit and went below the ambient 25 degrees C; fixed here. Asserts the corrected values, then puts
 * back the recorded ones.
 */
function checkThermalPast(actual: any[], recorded: any[]): void {
  for (let i = 27; i <= 31; i++) {
    expect(recorded[i].earlier).toBeLessThan(25);
    expect(actual[i].earlier).toBe(25);
    actual[i].earlier = recorded[i].earlier;
  }
}

describe.each(modules)('%s parity', (name, script, driver) => {
  it('matches the recorded run', () => {
    const { samples } = JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
    // Through JSON, as the fixture was.
    const actual = JSON.parse(JSON.stringify(script(driver())));
    if (name === 'gpsdo') {
      checkOutageHoldover(actual, samples);
      checkReacquisition(actual)(samples);
    }
    if (name === 'buc') checkThermalPast(actual, samples);
    expectSame(actual, samples, name);
  });
});
