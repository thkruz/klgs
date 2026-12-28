import { describe, expect, it } from 'vitest';
import { Antenna, type AntennaRfInput } from '../src/antenna';
import { type DishConfig, S_BAND_LEO_3M7 } from '../src/antenna-config';
import * as dish from '../src/dish';
import type { RfCarrier } from '../src/units';
import { context, fill } from './rigs';

const F = 2245e6;
const C = 299_792_458;
const ctx = () => context().ctx;
const carrier = (c: object = {}) => fill({ signalId: 'a', frequency: F, power: -100, bandwidth: 1e6, polarization: 'RHCP', ...c }) as unknown as RfCarrier;
const input = (i: Partial<AntennaRfInput> = {}): AntennaRfInput => ({ isLive: true, isLoopback: false, polarizationDeg: 0, rxArrivals: [], txCarriers: [], ...i });
const linear: DishConfig = { ...S_BAND_LEO_3M7, polType: 'linear', xpdDb: 30 };
const noise = { frequencyHz: F, gasAttenuationDb: 0.05 };

it('includes both band edges and uses a beacon at the receive ceiling as the reference', () => {
  const { minRxHz, maxRxHz, minTxHz, maxTxHz } = linear;
  for (const hz of [minRxHz, maxRxHz, minTxHz, maxTxHz]) expect(dish.isDishFrequencyInRange(linear, hz)).toBe(true);
  expect(dish.isDishFrequencyInRange(linear, minRxHz - 1)).toBe(false);
  expect(dish.isDishFrequencyInRange(linear, maxTxHz + 1)).toBe(false);
  expect(dish.dishReferenceHz(linear, maxRxHz)).toBe(maxRxHz);
  expect(dish.dishReferenceHz(linear, maxRxHz + 1)).toBe((minRxHz + maxRxHz) / 2);
});

function received(antenna: Antenna, offAxisDeg = 0, c: object = {}, i: Partial<AntennaRfInput> = {}) {
  antenna.update(input({ rxArrivals: [{ carrier: carrier(c), offAxisDeg }], ...i }));
  return antenna.rxOutputs[0]!.power;
}

describe('each gain and loss is counted once from flux to the LNA input', () => {
  const config: DishConfig = { ...S_BAND_LEO_3M7, pointingSigmaDeg: 0, xpdDb: 100, circularCrossPolLossDb: 100 };
  const antenna = new Antenna(ctx(), config);
  // Flux density in dBW/m2, and the isotropic level it stands for
  const flux = -120;
  const lambda = C / F;
  const isotropicDbm = flux + 10 * Math.log10(lambda ** 2 / (4 * Math.PI)) + 30;
  const surface = Math.exp(-(((4 * Math.PI * 0.001) / lambda) ** 2));
  const efficiency = 0.615 * surface * (1 - 0.05) ** 2;
  const area = (Math.PI * 3.7 ** 2) / 4;
  const atApertureDbm = flux + 10 * Math.log10(area * efficiency) + 30;

  it('on boresight is flux x area x efficiency, less the feed loss', () => {
    expect(received(antenna, 0, { power: isotropicDbm })).toBeCloseTo(atApertureDbm - 0.5, 4);
  });

  it('off boresight takes the pointing loss once more', () => {
    const half = dish.beamwidthDeg(config, F) / 2;
    expect(antenna.pointingLossDb(half, F)).toBeCloseTo(3, 9);
    expect(received(antenna, half, { power: isotropicDbm })).toBeCloseTo(atApertureDbm - 0.5 - 3, 4);
  });

  it('G/T uses the gain and the noise of that same plane', () => {
    const tSys = antenna.systemNoise(noise).systemK;
    const gain = dish.peakGainDbi(config, F) - 0.5;
    expect(antenna.gOverTDbPerK(noise)).toBeCloseTo(gain - 10 * Math.log10(tSys), 9);
  });
});

describe('dish', () => {
  it('has the assumed S-band gain and beamwidth', () => {
    expect(dish.peakGainDbi(S_BAND_LEO_3M7, F)).toBeCloseTo(35.7, 0);
    expect(dish.beamwidthDeg(S_BAND_LEO_3M7, F)).toBeCloseTo((70 * C) / F / 3.7, 6);
  });

  it('clamps illumination efficiency and blockage', () => {
    const at = (c: Partial<DishConfig>) => dish.apertureEfficiency({ ...S_BAND_LEO_3M7, surfaceRmsM: 0, ...c }, F);
    expect(at({ efficiency: 2, blockageFraction: 0 })).toBeCloseTo(0.95, 12);
    expect(at({ efficiency: 0, blockageFraction: 0 })).toBeCloseTo(0.01, 12);
    expect(at({ efficiency: 0.5, blockageFraction: 0.9 })).toBeCloseTo(0.5 * 0.7 ** 2, 12);
  });

  it('follows the pattern: main lobe, then sidelobes, -10 dBi far out', () => {
    const c = S_BAND_LEO_3M7;
    const peak = dish.peakGainDbi(c, F);
    const bw = dish.beamwidthDeg(c, F);
    expect(dish.patternGainDbi(c, 0, F)).toBeCloseTo(peak, 9);
    expect(dish.patternGainDbi(c, bw / 2, F)).toBeCloseTo(peak - 3, 9);
    expect(dish.patternGainDbi(c, bw * 3, F)).toBeLessThan(peak - 10);
    expect(dish.patternGainDbi(c, 90, F)).toBeCloseTo(-10, 9);
    expect(dish.mainLobeEdgeDeg(c, F)).toBeGreaterThan(bw / 2);
    const scanned = { peakGainDbi: peak - 2 };
    expect(dish.patternGainDbi(c, 0, F, scanned)).toBeCloseTo(peak - 2, 9);
    expect(dish.patternGainDbi(c, bw / 2, F, scanned)).toBeCloseTo(peak - 5, 9);
    expect(dish.mainLobeEdgeDeg(c, F, { beamwidthDeg: bw * 2 })).toBeGreaterThan(dish.mainLobeEdgeDeg(c, F));
  });

  it('combines wind and jitter with the off-axis angle in quadrature', () => {
    expect(dish.effectiveOffAxisDeg({ ...S_BAND_LEO_3M7, pointingSigmaDeg: 2 }, 3, 6)).toBeCloseTo(7, 12);
  });

  it('takes the static feed loss, or the model against frequency', () => {
    expect(dish.feedLossDb(S_BAND_LEO_3M7, F)).toBe(0.5);
    const modelled = { ...S_BAND_LEO_3M7, feedLossModel: { a: 0.2, b: 0.1, c: 0.01 } };
    expect(dish.feedLossDb(modelled, 4e9)).toBeCloseTo(0.2 + 0.1 * 2 + 0.01 * 4, 9);
    expect(dish.feedLossDb(modelled, 0)).toBe(0.2);
  });

  it('quotes at the beacon only inside the receive band', () => {
    expect(dish.dishReferenceHz(S_BAND_LEO_3M7, 2200e6)).toBe(2200e6);
    expect(dish.dishReferenceHz(S_BAND_LEO_3M7, 2100e6)).toBe(F);
    expect(dish.dishReferenceHz(S_BAND_LEO_3M7)).toBe(F);
  });
});

describe('polarization mismatch', () => {
  const circular = { ...S_BAND_LEO_3M7, xpdDb: 30 };

  it('charges half the power for linear on circular and circular on linear', () => {
    expect(dish.polarizationMismatchDb(circular, 'H', 0)).toBeCloseTo(10 * Math.log10(2), 9);
    expect(dish.polarizationMismatchDb(linear, 'LHCP', 0)).toBeCloseTo(10 * Math.log10(2), 9);
  });

  it('takes the loss of each hand from the feed', () => {
    const c = { ...circular, circularCrossPolLossDb: 12 };
    expect(dish.polarizationMismatchDb(c, 'LHCP', 0, 'RHCP')).toBeCloseTo(12, 9);
    expect(dish.polarizationMismatchDb(c, 'RHCP', 0, 'RHCP')).toBeCloseTo(0.283, 3);
    expect(dish.polarizationMismatchDb(circular, 'LHCP', 0)).toBeCloseTo(0.0043451, 6);
    expect(dish.polarizationMismatchDb({ ...circular, xpdDb: 25 }, 'LHCP', 0, 'RHCP')).toBeCloseTo(25, 9);
  });

  it('couples a skewed linear carrier down to the XPD floor', () => {
    const r = (87 * Math.PI) / 180;
    expect(dish.polarizationMismatchDb(linear, 'H', 87)).toBeCloseTo(-10 * Math.log10(Math.cos(r) ** 2 + 1e-3 * Math.sin(r) ** 2), 9);
    expect(dish.polarizationMismatchDb(linear, 'V', 90)).toBeCloseTo(30, 9);
  });
});

describe('Antenna carriers', () => {
  it('leaves a linear carrier on a linear feed to the OMT', () => {
    const antenna = new Antenna(ctx(), linear);
    expect(received(antenna, 0, { polarization: 'H' }, { polarizationDeg: 60 })).toBe(received(antenna, 0, { polarization: 'H' }));
  });

  it('radiates boresight EIRP, with linear carriers at the feed angle', () => {
    const antenna = new Antenna(ctx(), linear);
    antenna.update(input({ polarizationDeg: 20, txCarriers: [carrier({ power: 40, frequency: 2060e6, polarization: 'H' })] }));
    const out = antenna.txOutputs[0]!;
    expect(out.power).toBeCloseTo(antenna.eirpDbw(40, 2060e6) + 30, 9);
    expect(out.rotation).toBe(20);
    expect(antenna.eirpDbw(-Infinity, 2060e6)).toBe(-Infinity);
  });

  it('charges ice in both directions and in EIRP', () => {
    const antenna = new Antenna(ctx());
    const dry = received(antenna);
    const eirp = antenna.eirpDbw(40, F);
    antenna.state.iceAccumulationDb = 2;
    expect(received(antenna)).toBeCloseTo(dry - 2, 9);
    expect(antenna.eirpDbw(40, F)).toBeCloseTo(eirp - 2, 9);
  });

  it('carries nothing when not live, and radiates nothing in loopback', () => {
    const antenna = new Antenna(ctx());
    const both = { rxArrivals: [{ carrier: carrier(), offAxisDeg: 0 }], txCarriers: [carrier()] };
    antenna.update(input({ ...both, isLive: false }));
    expect([antenna.rxOutputs.length, antenna.txOutputs.length]).toEqual([0, 0]);
    antenna.update(input({ ...both, isLoopback: true }));
    expect([antenna.rxOutputs.length, antenna.txOutputs.length]).toEqual([1, 0]);
  });
});

describe('Antenna noise', () => {
  it('rises by the authored sun rise at the LNA input', () => {
    const antenna = new Antenna(ctx());
    const clear = antenna.systemNoise(noise).systemK;
    antenna.state.skyNoiseRiseDb = 3;
    expect(10 * Math.log10(antenna.systemNoise(noise).systemK / clear)).toBeCloseTo(3, 9);
    expect(antenna.weatherCnLossDb(noise)).toBeCloseTo(0, 9);
  });

  it('adds feed noise with ice, sky noise with rain and aggregate noise as given', () => {
    const antenna = new Antenna(ctx());
    const clear = antenna.systemNoise(noise).systemK;
    const rain = { ...noise, rainAttenuationDb: 1 };
    expect(antenna.rainCnLossDb(noise)).toBeCloseTo(0, 9);
    expect(antenna.rainCnLossDb(rain)).toBeGreaterThan(1);
    expect(antenna.weatherCnLossDb(rain)).toBeCloseTo(antenna.rainCnLossDb(rain), 9);
    expect(antenna.systemNoise({ ...noise, aggregateK: 10 }).systemK).toBeCloseTo(clear + 10, 9);
    antenna.state.iceAccumulationDb = 1;
    expect(antenna.systemNoise(noise).systemK).toBeGreaterThan(clear);
    expect(antenna.weatherCnLossDb(noise)).toBeGreaterThan(1);
  });

  it('uses the receiver temperature when given, and reports the noise floor', () => {
    const antenna = new Antenna(ctx());
    expect(antenna.systemNoise({ ...noise, receiverK: 200 }).receiverK).toBe(200);
    const narrow = antenna.antennaNoiseFloorDbm(noise, 1e6);
    expect(antenna.antennaNoiseFloorDbm(noise, 1e7)).toBeCloseTo(narrow + 10, 9);
  });
});

describe('Antenna carrier rain attenuation', () => {
  it('charges the carrier its own path attenuation and leaves the noise rise alone', () => {
    const antenna = new Antenna(ctx(), S_BAND_LEO_3M7);
    const rain = { ...noise, rainAttenuationDb: 2 };
    const low = { ...rain, carrierRainAttenuationDb: 2.5 };
    expect(antenna.rainCnLossDb(low) - antenna.rainCnLossDb(rain)).toBeCloseTo(0.5, 9);
    expect(antenna.weatherCnLossDb(low) - antenna.weatherCnLossDb(rain)).toBeCloseTo(0.5, 9);
    expect(antenna.systemNoise(low).systemK).toBe(antenna.systemNoise(rain).systemK);
  });
});

describe('Antenna conditions and snapshot', () => {
  it('reports ice, sun, skew and out-of-band carriers as codes, at their thresholds', () => {
    const antenna = new Antenna(ctx(), linear, { iceAccumulationDb: 0, skyNoiseRiseDb: 0.5 });
    antenna.update(input({ polarizationDeg: 45 }));
    expect(antenna.conditions()).toEqual([]);
    antenna.state.iceAccumulationDb = 0.1;
    antenna.state.skyNoiseRiseDb = 0.6;
    antenna.update(input({ polarizationDeg: -46, txCarriers: [carrier({ frequency: 1e9 })] }));
    expect(antenna.conditions().map((c) => c.code)).toEqual(['antenna.polarization-skew', 'antenna.sun-transit', 'antenna.ice-on-feed', 'antenna.frequency-out-of-range']);
  });

  it('restores a snapshot into an antenna in use', () => {
    const antenna = new Antenna(ctx(), linear, { iceAccumulationDb: 2 });
    antenna.setCircularHandedness('LHCP');
    antenna.update(input({ polarizationDeg: 50 }));
    const saved = antenna.snapshot();
    const other = new Antenna(ctx(), linear);
    const state = other.state;
    other.restore(saved);
    expect(other.state).toBe(state);
    expect(other.snapshot()).toEqual(saved);
    expect(other.conditions()).toEqual(antenna.conditions());
  });
});
