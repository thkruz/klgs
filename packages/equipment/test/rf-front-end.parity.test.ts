// The whole front end against the original modules, run together. Tolerance, declared before comparing: numbers
// within 1e-9 relative, everything else exact.
import { describe, expect, it } from 'vitest';
import recorded from './fixtures/rf-front-end.json';
import { rfFrontEndDriver } from './rf-front-end-rig';
import { rfFrontEndScript } from './rf-front-end-script';

function differences(actual: unknown, expected: unknown, path: string, found: string[]): string[] {
  if (typeof expected === 'number' && typeof actual === 'number') {
    if (Math.abs(actual - expected) > 1e-9 * Math.max(Math.abs(expected), 1e-12)) found.push(`${path}: ${actual} != ${expected}`);
  } else if (expected !== null && typeof expected === 'object' && actual !== null && typeof actual === 'object') {
    for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
      differences((actual as never)[key], (expected as never)[key], `${path}.${key}`, found);
    }
  } else if (actual !== expected) {
    found.push(`${path}: ${String(actual)} != ${String(expected)}`);
  }
  return found;
}

describe('RF front end parity', () => {
  it('matches the recorded session', () => {
    const samples = JSON.parse(JSON.stringify(rfFrontEndScript(rfFrontEndDriver()))) as unknown[];
    expect(samples.length).toBe(recorded.length);
    const found: string[] = [];
    for (let i = 0; i < recorded.length && found.length === 0; i++) differences(samples[i], recorded[i], `sample ${i}`, found);
    expect(found.slice(0, 25)).toEqual([]);
  });
});
