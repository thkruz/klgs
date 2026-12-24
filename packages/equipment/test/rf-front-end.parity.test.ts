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

// What the original left off the noise ahead of the AGC, dB, by sample. The IF cable is 3 dB in every sample.
const CABLE_DB = 3;
/** LNB compression with a transmit loop driving its input. */
const COMPRESSION_DB: Record<number, number> = { 66: 0.858, 67: 0.858, 70: 99.835 };
/** Notch in the filter band (38 to 44), and the band of a loop carrier on the LNB passband skirt (66, 67). */
const BAND_LOSS_DB: Record<number, number> = { 38: 0.469, 39: 0.469, 40: 0.469, 41: 0.469, 42: 3.106, 43: 3.106, 44: 3.106, 66: 4.966, 67: 4.966 };

/**
 * Where the noise fix departs from the recording: the noise now pays the post-LNA losses, so the AGC, which levels
 * carriers and noise together, settles a little higher. Asserts the corrected values, then puts back the recorded
 * ones. RX IF powers are still compared, with the change of AGC gain taken out.
 */
function checkNoiseLosses(now: any, was: any, n: number): void {
  const compression = COMPRESSION_DB[n] ?? 0;
  const extraGain = now.states.agc.currentGain - was.states.agc.currentGain;
  // Noise only reaches the AGC lower, so its gain can rise by no more than the cable loss.
  expect(extraGain).toBeGreaterThanOrEqual(-1e-9);
  expect(extraGain).toBeLessThanOrEqual(CABLE_DB + 1e-9);

  // The recording kept the noise of an LNB that was switched off. Nothing leaves one now.
  if (was.externalNoise !== null && !now.states.lnb.isPowered) {
    expect(now.externalNoise, `sample ${n} noise with the LNB off`).toBeNull();
    now.externalNoise = was.externalNoise;
  } else if (was.externalNoise !== null) {
    expect(now.externalNoise - extraGain, `sample ${n} noise`).toBeCloseTo(was.externalNoise - CABLE_DB - compression - (BAND_LOSS_DB[n] ?? 0), 2);
    now.externalNoise = was.externalNoise;
  }
  // gain[1] is RX IF, gain[7] is RX RF post LNA; -Infinity is saved as null.
  if (was.gain[1] !== null) {
    expect(now.gain[1] - extraGain, `sample ${n} RX IF gain`).toBeCloseTo(was.gain[1] - CABLE_DB - compression, 2);
    now.gain[1] = was.gain[1];
  }
  if (compression && was.gain[7] !== null) {
    expect(now.gain[7], `sample ${n} post-LNA gain`).toBeCloseTo(was.gain[7] - compression, 2);
    now.gain[7] = was.gain[7];
  }
  now.lines[1].forEach((carrier: any[], i: number) => (carrier[2] -= extraGain));
  if (now.coupled[1].power !== null) now.coupled[1].power -= extraGain;
  // The AGC meters and gain follow from the loop's history.
  for (const key of ['currentGain', 'inputPower', 'outputPower']) now.states.agc[key] = was.states.agc[key];
}

/** Carrier id, frequency and power, leaving the flags. */
const onLine = (carriers: any[][]) => carriers.map((c) => c.slice(0, 3));

/**
 * Where the OMT order fix departs from the recording: transmit leaves the OMT in the step the HPA puts it out, one
 * step earlier. Sample 68 is that step; 69 is the first of the antenna loopback, which now already returns it. Both
 * then read as the recording does one step later. Asserts that, then puts back the recorded values.
 */
function checkTransmitTiming(now: any, was: any, next: any, n: number): void {
  if (n === 68) {
    expect(onLine(now.lines[4])).toEqual(onLine(next.lines[4]));
    expect(now.coupled[4].power).toBeCloseTo(next.coupled[4].power, 6);
    [now.lines[4], now.coupled[4]] = [was.lines[4], was.coupled[4]];
  }
  if (n !== 69) return;
  for (const tap of [6, 7]) {
    expect(onLine(now.lines[tap])).toEqual(onLine(next.lines[tap]));
    expect(now.coupled[tap].power).toBeCloseTo(next.coupled[tap].power, 6);
    [now.lines[tap], now.coupled[tap]] = [was.lines[tap], was.coupled[tap]];
  }
  // The loop drives the LNB hard into compression, which the noise pays too.
  expect(now.gain[7]).toBeCloseTo(was.gain[7] - COMPRESSION_DB[70], 2);
  expect(now.gain[1]).toBeCloseTo(-72.726, 2);
  expect(now.externalNoise).toBeCloseTo(-179.068, 2);
  expect([now.states.agc.inputPower, now.states.agc.outputPower]).toEqual([-120, -120]); // no carrier reaches the IF
  [now.gain[1], now.gain[7], now.externalNoise, now.states.agc] = [was.gain[1], was.gain[7], was.externalNoise, was.states.agc];
}

/** Samples 77 to 79 are in a signal outage. The original stayed locked through it; fixed here. */
function checkOutageLock(actual: any, recorded: any, i: number): void {
  if (i < 77 || i > 79) return;
  const [now, was] = [actual.states.gpsdo, recorded.states.gpsdo];
  expect([now.isInHoldover, now.isLocked]).toEqual([true, false]);
  now.isLocked = was.isLocked;
}

describe('RF front end parity', () => {
  it('matches the recorded session', () => {
    const samples = JSON.parse(JSON.stringify(rfFrontEndScript(rfFrontEndDriver()))) as unknown[];
    expect(samples.length).toBe(recorded.length);
    const found: string[] = [];
    const inverted = new Set<string>();
    for (let i = 0; i < recorded.length && found.length === 0; i++) {
      checkInversion(samples[i], recorded[i], inverted);
      checkOutageLock(samples[i], recorded[i], i);
      checkTransmitTiming(samples[i], recorded[i], recorded[i + 1], i);
      // Sample 69 has had its noise figures checked above.
      if (i !== 69) checkNoiseLosses(samples[i], recorded[i], i);
      differences(samples[i], recorded[i], `sample ${i}`, found);
    }
    expect(found.slice(0, 25)).toEqual([]);
    expect([...inverted].sort()).toEqual(['ifFilter', 'lines.1', 'lines.2', 'lines.3', 'lines.4', 'lines.6', 'lines.7', 'lnb', 'notch']);
  });
});
