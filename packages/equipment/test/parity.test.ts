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

describe.each(modules)('%s parity', (name, script, driver) => {
  it('matches the recorded run', () => {
    const { samples } = JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
    // Through JSON, as the fixture was.
    expectSame(JSON.parse(JSON.stringify(script(driver()))), samples, name);
  });
});
