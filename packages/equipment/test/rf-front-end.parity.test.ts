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

/**
 * Where a fix departs from the recording, the inversion flag only: the BUC now marks its high-side output, and the
 * LNB toggles that flag back. Only the transmit carriers `up1` and `up2` are affected. Puts the recorded value back
 * after asserting the corrected one, so everything else is still compared.
 */
function checkInversion(actual: any, expected: any, seen: Set<string>): void {
  const sections = (s: any) => ({ ...Object.fromEntries(s.lines.map((l: unknown, i: number) => [`lines.${i}`, l])), notch: s.notch, ifFilter: s.ifFilter, lnb: s.lnb });
  const rec = sections(expected) as Record<string, any[][]>;
  for (const [name, carriers] of Object.entries(sections(actual) as Record<string, any[][]>)) {
    carriers.forEach((carrier, i) => {
      const was = rec[name][i];
      // lines.0 is the transmit IF, ahead of the BUC.
      if (!was || !String(carrier[0]).startsWith('up') || name === 'lines.0') return;
      // Recorded null: on the RF side of an inverting BUC, so now true. Recorded true: after the LNB, so now false.
      expect(carrier[5], `${name} ${carrier[0]}`).toBe(was[5] === null);
      carrier[5] = was[5];
      seen.add(name);
    });
  }
}

describe('RF front end parity', () => {
  it('matches the recorded session', () => {
    const samples = JSON.parse(JSON.stringify(rfFrontEndScript(rfFrontEndDriver()))) as unknown[];
    expect(samples.length).toBe(recorded.length);
    const found: string[] = [];
    const inverted = new Set<string>();
    for (let i = 0; i < recorded.length && found.length === 0; i++) {
      checkInversion(samples[i], recorded[i], inverted);
      differences(samples[i], recorded[i], `sample ${i}`, found);
    }
    expect(found.slice(0, 25)).toEqual([]);
    expect([...inverted].sort()).toEqual(['ifFilter', 'lines.1', 'lines.2', 'lines.3', 'lines.4', 'lines.6', 'lines.7', 'lnb', 'notch']);
  });
});
