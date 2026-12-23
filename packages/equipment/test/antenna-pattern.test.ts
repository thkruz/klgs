import { describe, expect, it } from 'vitest';
import { Antenna } from '../src/antenna';
import { type DishConfig, S_BAND_LEO_3M7 } from '../src/antenna-config';
import { type AntennaPattern, wirePattern } from '../src/antenna-pattern';
import { measureBeacon } from '../src/beacon-receiver';
import type { RfCarrier } from '../src/units';
import { context, fill } from './rigs';

const F = 436e6;
const carrier = (c: object = {}) => fill({ signalId: 'a', frequency: F, power: -100, bandwidth: 1e4, polarization: 'RHCP', ...c }) as unknown as RfCarrier;
const config: DishConfig = { ...S_BAND_LEO_3M7, minRxHz: 420e6, maxRxHz: 450e6, minTxHz: 420e6, maxTxHz: 450e6, pointingSigmaDeg: 0, feedLossDb: 0.5, feedLossModel: undefined };
const yagi = wirePattern({ gainDbi: 12, beamwidthDeg: 40, frontToBackDb: 18 });
const antennaWith = (pattern?: AntennaPattern) => new Antenna(context().ctx, config, {}, undefined, pattern);
const noise = { frequencyHz: F, gasAttenuationDb: 0.02 };

describe('wire pattern', () => {
  it('is 3 dB down at half the beamwidth, 12 dB at the full one, and never under the front-to-back level', () => {
    expect(yagi.gainDbi(0, F)).toBe(12);
    expect(yagi.gainDbi(20, F)).toBeCloseTo(9, 9);
    expect(yagi.gainDbi(40, F)).toBeCloseTo(0, 9);
    expect(yagi.gainDbi(-40, F)).toBeCloseTo(0, 9);
    expect(yagi.gainDbi(180, F)).toBe(-6);
  });
});

describe('an antenna takes every gain from its pattern', () => {
  const antenna = antennaWith(yagi);
  const loss = 100 + antenna.receive({ carrier: carrier(), offAxisDeg: 0 }, { polarizationDeg: 0 }).power - 12;

  it('on receive, transmit, EIRP, pointing loss and G/T', () => {
    expect(loss).toBeLessThanOrEqual(-0.5);
    expect(antenna.receive({ carrier: carrier(), offAxisDeg: 180 }, { polarizationDeg: 0 }).power).toBeCloseTo(-100 - 6 + loss, 9);
    expect(antenna.radiate(carrier({ power: 40 }), 0).power).toBeCloseTo(52 + loss, 9);
    expect(antenna.eirpDbw(40, F)).toBeCloseTo(10 + 12 - 0.5, 9);
    expect(antenna.pointingLossDb(20, F)).toBeCloseTo(3, 9);
    expect(antenna.gOverTDbPerK(noise)).toBeCloseTo(11.5 - 10 * Math.log10(antenna.systemNoise(noise).systemK), 9);
  });

  it('for the ground noise: half the pattern sees the ground at the horizon', () => {
    const at = (elevationDeg: number) => antenna.systemNoise({ ...noise, elevationDeg }).systemK;
    expect(at(20)).toBeGreaterThan(at(90));
    expect(at(5)).toBeGreaterThan(at(20));
  });

  it('but a mask can give another pattern for the ground noise', () => {
    const mask: AntennaPattern = { ...yagi, gainDbi: () => 12 };
    const at = (pattern: AntennaPattern) => antennaWith(pattern).systemNoise({ ...noise, elevationDeg: 10 }).systemK;
    expect(at({ ...mask, groundNoiseGainDbi: yagi.gainDbi })).toBe(at(yagi));
    expect(at(mask)).not.toBeCloseTo(at(yagi), 1);
  });
});

describe('beacon receiver', () => {
  const base = { tunedHz: 1e9, searchBandwidthHz: 100e3, trackingBandwidthHz: 1e3, noiseDbm: -80, isReceiverPowered: true };
  const cw = (hz: number, power: number, bandwidth = 0) => carrier({ frequency: hz, power, bandwidth });
  const read = (carriers: RfCarrier[], more: object = {}) => measureBeacon({ ...base, carriers, ...more });

  it('takes the strongest carrier in the search band', () => {
    expect(read([cw(1e9, -60), cw(1e9 + 50e3, -55), cw(1e9 - 50_001, -20)])).toEqual({ powerDbm: -55, cnDb: 25 });
  });

  it('adds the part of a wide carrier inside the tracking bandwidth to the noise', () => {
    // -50 dBm over 1 MHz has -80 dBm in 1 kHz, as much as the noise
    expect(read([cw(1e9, -40), cw(1e9, -50, 1e6)])?.cnDb).toBeCloseTo(40 - 10 * Math.log10(2), 6);
  });

  it('reads nothing without a carrier, without power, or far under the noise', () => {
    expect(read([])).toBeNull();
    expect(read([cw(1e9, Number.NEGATIVE_INFINITY)])).toBeNull();
    expect(read([cw(1e9, -60)], { isReceiverPowered: false })).toBeNull();
    expect(read([cw(1e9, -101)])).toBeNull();
    expect(read([cw(1e9, -100)])?.cnDb).toBe(-20);
  });
});
