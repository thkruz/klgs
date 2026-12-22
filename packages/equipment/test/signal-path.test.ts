import { describe, expect, it } from 'vitest';
import {
  antennaNoiseAtLnaK,
  externalNoiseDbm,
  gainToTapDb,
  noiseAtTapDbm,
  preAgcNoiseDbm,
  preAgcNoiseMw,
  type SignalPathState,
  systemNoiseK,
  totalRxGainDb,
} from '../src/signal-path';
import { TapPoint } from '../src/tap-points';
import type { NotchConfig } from '../src/notch-filter';

const path = (over: Partial<SignalPathState> = {}): SignalPathState => ({
  antenna: { isPowered: true, noiseAtLnaK: 45 },
  omt: { isPowered: true, insertionLossDb: 0.5, excessRxInsertionLossDb: 0 },
  lnb: { isPowered: true, isLivePowered: true, gainDb: 60, noiseTemperatureK: 50 },
  filter: { isPowered: true, bandwidthMHz: 20, insertionLossDb: 2 },
  agc: { isBypassed: false, currentGainDb: 10 },
  buc: { gainDb: 40 },
  hpa: { gainDb: 30 },
  cables: { bucToHpaDb: 1, hpaToFeedDb: 0.5 },
  ...over,
});

const withExcess = (antennaK: number, excessDb: number) =>
  path({ antenna: { isPowered: true, noiseAtLnaK: antennaK }, omt: { isPowered: true, insertionLossDb: 0.5, excessRxInsertionLossDb: excessDb } });

describe('receive path accounting', () => {
  it.each([
    [0, 45],
    [-1, 45],
    [1e-9, 45.00000005641333],
    [0.001, 45.05640684045165],
    [0.1, 50.57688086582639],
    [1, 95.38958249255103],
    [10, 265.5],
    [30, 289.755],
    [NaN, 45],
    [Infinity, 290],
  ])('takes %s dB of excess feed loss into the antenna noise', (excessDb, kelvin) => {
    expect(antennaNoiseAtLnaK(withExcess(45, excessDb)) / kelvin).toBeCloseTo(1, 9);
  });

  it('counts the receiver noise once, on top of the antenna noise', () => {
    expect(systemNoiseK(path())).toBe(95);
    // LNB not running: the assumed 1 dB noise figure, 290 x (10^0.1 - 1) K.
    const off = path({ lnb: { isPowered: false, isLivePowered: false, gainDb: 60, noiseTemperatureK: 290 } });
    expect(systemNoiseK(off)).toBeCloseTo(45 + 290 * (10 ** 0.1 - 1), 9);
    expect(systemNoiseK(path({ antenna: null }))).toBe(50);
  });

  it.each([
    ['switched off', false],
    ['without its supply', true],
  ])('gives no gain and no noise after an LNB that is %s', (_, isPowered) => {
    const dead = path({ lnb: { isPowered, isLivePowered: false, gainDb: 60, noiseTemperatureK: 290 } });
    expect(gainToTapDb(dead, TapPoint.RX_RF_POST_LNA)).toBe(Number.NEGATIVE_INFINITY);
    expect(gainToTapDb(dead, TapPoint.RX_IF)).toBe(Number.NEGATIVE_INFINITY);
    expect(externalNoiseDbm(dead)).toBe(Number.NEGATIVE_INFINITY);
    expect(preAgcNoiseMw(dead)).toBe(0);
  });

  it('splits external noise into the part the AGC takes and its own gain', () => {
    const ktbDbm = 10 * Math.log10(1.380649e-23 * 95 * 20e6) + 30;
    expect(preAgcNoiseDbm(path())).toBeCloseTo(ktbDbm + 58, 9);
    expect(10 * Math.log10(preAgcNoiseMw(path()))).toBeCloseTo(ktbDbm + 58, 9);
    expect(externalNoiseDbm(path())).toBeCloseTo(ktbDbm + 68, 9);
    expect(totalRxGainDb(path({ agc: { isBypassed: true, currentGainDb: 10 } }))).toBe(58);
  });

  it('keeps noise apart from the gain up to the tap', () => {
    const at = (tap: TapPoint, kelvin: number) =>
      expect(noiseAtTapDbm(path(), tap, 1e6)).toBeCloseTo(10 * Math.log10(1.380649e-23 * kelvin * 1e6) + 30, 9);
    at(TapPoint.RX_RF_PRE_OMT, 45);
    at(TapPoint.RX_RF_POST_OMT, 45);
    at(TapPoint.RX_RF_POST_LNA, 95);
    at(TapPoint.RX_IF, 95);
    at(TapPoint.TX_RF_POST_HPA, 290);
  });

  it('accumulates gain to each tap once', () => {
    const gains = Object.fromEntries(Object.values(TapPoint).map((tap) => [tap, gainToTapDb(path(), tap)]));
    expect(gains).toEqual({
      [TapPoint.TX_IF]: 0,
      [TapPoint.RX_IF]: 68,
      [TapPoint.TX_RF_POST_BUC]: 40,
      [TapPoint.TX_RF_POST_HPA]: 69,
      [TapPoint.TX_RF_POST_OMT]: 68,
      [TapPoint.RX_RF_PRE_OMT]: 0,
      [TapPoint.RX_RF_POST_OMT]: 0,
      [TapPoint.RX_RF_POST_LNA]: 60,
    });
  });

  it('takes the post-LNA losses off the noise once', () => {
    const lossy = path({
      lnb: { isPowered: true, isLivePowered: true, gainDb: 60, noiseTemperatureK: 50, compressionDb: 3 },
      cables: { bucToHpaDb: 1, hpaToFeedDb: 0.5, rxIfDb: 10 },
    });
    const ktbDbm = 10 * Math.log10(1.380649e-23 * 95 * 20e6) + 30;
    expect(preAgcNoiseDbm(lossy)).toBeCloseTo(ktbDbm + 60 - 3 - 10 - 2, 9);
    expect(gainToTapDb(lossy, TapPoint.RX_RF_POST_LNA)).toBe(57);
    expect(gainToTapDb(lossy, TapPoint.RX_IF)).toBe(55);
  });

  it('takes the notches and the LNB passband off the noise over the filter band', () => {
    // Mean of a flat spectrum over 20 MHz through |H|^2.
    const lossDb = (h: (offsetMHz: number) => number) => {
      let sum = 0;
      for (let i = 0; i < 20000; i++) sum += h(-10 + (i + 0.5) / 1000);
      return -10 * Math.log10(sum / 20000);
    };
    const at = (centreMHz: number, notches: NotchConfig[] = []) =>
      preAgcNoiseDbm(path()) - preAgcNoiseDbm(path({ noiseBand: { centreHz: centreMHz * 1e6, isDirectSampling: false, notches } }));
    const notch = { centerFrequency: 1500, bandwidth: 10, depth: 30, enabled: true } as NotchConfig;
    expect(at(1500)).toBe(0);
    expect(at(1500, [{ ...notch, enabled: false }])).toBe(0);
    expect(at(1500, [notch])).toBeCloseTo(lossDb((x) => 1 - (1 - 1e-3) / (1 + (x / 5) ** 8)), 3);
    // Centred on the 2150 MHz edge: a 25 MHz skirt, third order.
    expect(at(2150)).toBeCloseTo(lossDb((x) => (x <= 0 ? 1 : 1 / (1 + (x / 25) ** 6))), 3);
  });

  it('passes nothing past a stage without power', () => {
    const noLnb = path({ lnb: { isPowered: false, isLivePowered: false, gainDb: 60, noiseTemperatureK: 290 } });
    expect(gainToTapDb(noLnb, TapPoint.RX_RF_POST_LNA)).toBe(-Infinity);
    expect(gainToTapDb(noLnb, TapPoint.RX_IF)).toBe(-Infinity);
    const noFilter = path({ filter: { isPowered: false, bandwidthMHz: 20, insertionLossDb: 2 } });
    expect(noiseAtTapDbm(noFilter, TapPoint.RX_IF, 1e6)).toBe(-Infinity);
    expect(gainToTapDb(path({ antenna: null }), TapPoint.RX_RF_PRE_OMT)).toBe(-Infinity);
    // No noise comes out of an unpowered filter bank either.
    expect(preAgcNoiseMw(noFilter)).toBe(0);
    expect(externalNoiseDbm(noFilter)).toBe(-Infinity);
  });
});
