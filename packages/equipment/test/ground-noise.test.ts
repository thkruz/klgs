import { describe, expect, it } from 'vitest';
import { Antenna } from '../src/antenna';
import { S_BAND_LEO_3M7 } from '../src/antenna-config';
import { SimulationClock } from '../src/clock';
import { groundFraction, patternRings } from '../src/ground-noise';
import { randomStreams } from '../src/random';

describe('the part of a pattern that sees the ground', () => {
  it('is half of an isotropic pattern at every elevation', () => {
    const rings = patternRings(() => 0);
    for (const el of [0, 5, 30, 60, 90]) expect(groundFraction(rings, el)).toBeCloseTo(0.5, 2);
  });

  it('is all or nothing of a narrow beam away from the horizon, and half on it', () => {
    const rings = patternRings((offAxisDeg) => (offAxisDeg < 10 ? 0 : -300));
    expect(groundFraction(rings, 20)).toBeCloseTo(0, 9);
    expect(groundFraction(rings, 0)).toBeCloseTo(0.5, 9);
    expect(groundFraction(rings, -20)).toBeCloseTo(1, 9);
  });
});

describe('ground noise of the S-band dish', () => {
  const antenna = new Antenna({ clock: new SimulationClock(), random: randomStreams(1) }, S_BAND_LEO_3M7);
  // The same sky at every elevation, so only the ground pickup changes.
  const antennaK = (elevationDeg?: number, rainAttenuationDb = 0) =>
    antenna.systemNoise({ frequencyHz: 2.245e9, gasAttenuationDb: 0.2, rainAttenuationDb, ...(elevationDeg === undefined ? {} : { elevationDeg }) }).antennaK;

  it('is the configured pickup at the zenith and without an elevation', () => {
    expect(antennaK(90)).toBe(antennaK());
  });

  it('rises below 10 degrees and is small above 30', () => {
    const extra = (el: number) => antennaK(el) - antennaK();
    expect(extra(10)).toBeCloseTo(4.9, 0);
    expect(extra(5)).toBeGreaterThan(9); expect(extra(5)).toBeLessThan(13);
    expect(extra(1)).toBeGreaterThan(40);
    for (const el of [30, 40, 60]) expect(extra(el)).toBeLessThan(0.5);
    for (let el = 0; el < 30; el++) expect(extra(el)).toBeGreaterThan(extra(el + 1));
  });

  it('adds less behind rain, because the ground hides part of the warmer sky', () => {
    expect(antennaK(1, 10) - antennaK(undefined, 10)).toBeLessThan(antennaK(1) - antennaK());
  });
});
