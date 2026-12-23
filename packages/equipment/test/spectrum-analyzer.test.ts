import { describe, expect, it } from 'vitest';
import { SimulationClock } from '../src/clock';
import {
  analyzerBandwidths, type AnalyzerLine, autoRbwHz, type IfCarrier, instrumentNoiseDbm, minRbwForSpanHz, type NotchConfig, randomStreams,
  RfFrontEnd, type SpectrumSweep, SpectrumTrace, TapPoint,
} from '../src/index';

const POINTS = 2000;
const carrier = (power: number, bandwidth: number, more: object = {}) =>
  ({ signalId: 'c', frequency: 100e6, power, bandwidth, modulation: 'QPSK', fec: '1/2', ...more }) as unknown as IfCarrier;
const line = (more: Partial<AnalyzerLine> = {}): AnalyzerLine => ({
  carriers: [], noiseDbm: () => Number.NEGATIVE_INFINITY, couplingLossDb: 20, notches: [], ...more,
});
const notch: NotchConfig = { centerFrequency: 100, bandwidth: 2, depth: 30, enabled: true } as unknown as NotchConfig;

/** 20 MHz around 100 MHz in a 10 kHz filter, noise at -100 dBm. */
function sweep(more: Partial<SpectrumSweep> = {}, seed = 3) {
  const trace = new SpectrumTrace(POINTS);
  const settings: SpectrumSweep = {
    startHz: 90e6, stopHz: 110e6, rbwHz: 10e3, vbwHz: 10e3, detector: 'sample', lines: [line()], instrumentNoiseDbm: -100, lowestDbm: -200, ...more,
  };
  trace.sweep(settings, randomStreams(seed)('trace'));
  return trace;
}
const mean = (values: Float32Array) => values.reduce((sum, v) => sum + v, 0) / values.length;
const deviation = (values: Float32Array) => Math.sqrt(mean(values.map((v) => (v - mean(values)) ** 2)));
const CENTER = POINTS / 2;

describe('analyzer bandwidths', () => {
  it('follow the span on the 1-3-10 sequence', () => {
    expect([300, 3e6, 10e6, 60e6, 10e9].map(autoRbwHz)).toEqual([1, 10e3, 30e3, 100e3, 10e6]);
    expect([1e4, 1e6, 3e7, 6e7].map(minRbwForSpanHz)).toEqual([1, 100, 3000, 10e3]);
  });

  it('widen a filter too narrow for the span and say so', () => {
    expect(analyzerBandwidths(60e6, 1e3, null)).toMatchObject({ rbwHz: 10e3, vbwHz: 1e3, isRbwLimited: true });
    expect(analyzerBandwidths(60e6, 30e3, 300)).toMatchObject({ rbwHz: 30e3, vbwHz: 300, isRbwLimited: false });
    expect(analyzerBandwidths(60e6, null, null)).toMatchObject({ rbwHz: 100e3, isRbwLimited: false });
    // A Gaussian filter's noise bandwidth is 1.065 times its width at -3 dB.
    expect(analyzerBandwidths(60e6, null, null).noiseBandwidthHz / 100e3).toBeCloseTo(1.0645, 3);
  });
});

describe('noise on the trace', () => {
  it('reads 2.51 dB low with a deviation of 5.57 dB in a log detector', () => {
    const { noiseDbm } = sweep();
    expect(Math.abs(mean(noiseDbm) - -102.51)).toBeLessThan(0.5);
    expect(Math.abs(deviation(noiseDbm) - 5.57)).toBeLessThan(0.5);
  });

  it('gets smoother with a narrow video filter, and reads true with the average detector', () => {
    expect(Math.abs(deviation(sweep({ vbwHz: 1e3 }).noiseDbm) - 5.57 / Math.sqrt(10))).toBeLessThan(0.2);
    expect(Math.abs(mean(sweep({ detector: 'average', vbwHz: 1e3 }).noiseDbm) - -100)).toBeLessThan(0.3);
  });

  it('is the sum of the instrument and every line, and the coupler raises the instrument alone', () => {
    const noisy = line({ noiseDbm: () => -100 });
    expect(mean(sweep({ lines: [noisy, noisy], detector: 'average', vbwHz: 1e3 }).noiseDbm)).toBeCloseTo(-100 + 10 * Math.log10(3), 0);
    const [near, far] = [line({ couplingLossDb: 20 }), line({ couplingLossDb: 30 })];
    // kT at 290 K is -174 dBm/Hz.
    expect(Math.abs(instrumentNoiseDbm([far, near], 1e6, 22) - (-174 + 60 + 22 + 20))).toBeLessThan(0.1);
    expect(instrumentNoiseDbm([far], 1e6) - instrumentNoiseDbm([], 1e6)).toBeCloseTo(30, 6);
  });

  it('is the same again from the same position of the random stream', () => {
    expect(sweep().combinedDbm).toEqual(sweep().combinedDbm);
    expect(sweep({}, 4).combinedDbm).not.toEqual(sweep().combinedDbm);
  });
});

describe('carriers on the trace', () => {
  it('read their density in a narrow filter and their total power in a wide one', () => {
    const lines = [line({ carriers: [carrier(-40, 6e6)] })];
    // 5 Msps: the density is the power over the symbol rate.
    expect(sweep({ lines }).signalDbm[CENTER]).toBeCloseTo(-40 + 10 * Math.log10((10e3 * 1.0645) / 5e6), 1);
    expect(sweep({ lines: [line({ carriers: [carrier(-40, 60e3)] })], rbwHz: 1e6 }).signalDbm[CENTER]).toBeCloseTo(-40, 1);
  });

  it('show the shape of the filter when they are not modulated: 3 dB down at half its width', () => {
    const { signalDbm } = sweep({ lines: [line({ carriers: [carrier(-40, 1e3, { modulation: 'CW' })] })], rbwHz: 1e6 });
    expect(signalDbm[CENTER]).toBeCloseTo(-40, 1);
    // The middle of this point is 505 kHz out, where a Gaussian is 3.01 x 1.01^2 dB down.
    expect(signalDbm[CENTER + 50]).toBeCloseTo(-43.07, 1);
    expect(signalDbm[0]).toBe(Number.NEGATIVE_INFINITY);
  });

  it('add to noise as power: 3 dB for a carrier as strong as the noise', () => {
    const lines = [line({ carriers: [carrier(-100 + 10 * Math.log10(15e6 / (10e3 * 1.0645)), 18e6)] })];
    const { combinedDbm } = sweep({ lines, detector: 'average', vbwHz: 1e3 });
    expect(Math.abs(mean(combinedDbm.slice(CENTER - 500, CENTER + 500)) - -97)).toBeLessThan(0.2);
  });

  it('get skirts from an oscillator without lock, and none from a good one', () => {
    const at = (phaseNoiseDbcHz: number) => sweep({ lines: [line({ carriers: [carrier(-20, 1e3, { modulation: 'CW', phaseNoiseDbcHz })] })] }).signalDbm;
    // 1 MHz from the carrier is two decades past the 10 kHz corner: 40 dB less.
    expect(Math.abs(at(-60)[CENTER + 100] - (-20 - 60 - 40 + 10 * Math.log10(10e3 * 1.0645)))).toBeLessThan(0.2);
    expect(at(-100)[CENTER + 100]).toBe(Number.NEGATIVE_INFINITY);
  });

  it('dip in a notch, on its own line only', () => {
    // The carrier's level is after the notch, which took off 10 dB.
    const cut = line({ carriers: [carrier(-50, 6e6, { notchLossDb: 10 })], notches: [notch] });
    const plain = sweep({ lines: [line({ carriers: [carrier(-40, 6e6)] })] }).signalDbm;
    const notched = sweep({ lines: [cut] }).signalDbm;
    expect(notched[CENTER] - plain[CENTER]).toBeCloseTo(-30, 1);
    expect(notched[CENTER + 200]).toBeCloseTo(plain[CENTER + 200], 1);
    const both = sweep({ lines: [cut, line({ carriers: [carrier(-40, 6e6)] })] }).signalDbm;
    expect(both[CENTER]).toBeCloseTo(plain[CENTER], 1);
  });

  it('are left out when their level is not a number, and the trace stays finite', () => {
    const { combinedDbm } = sweep({ lines: [line({ carriers: [carrier(Number.NaN, 6e6), carrier(-40, Number.NaN), carrier(-40, 6e6, { frequency: Number.NaN })] })] });
    expect(combinedDbm.every(Number.isFinite)).toBe(true);
  });
});

describe('RfFrontEnd.tapLines', () => {
  it('gives the coupled lines with their noise, coupling and notches', () => {
    const clock = new SimulationClock();
    const rf = new RfFrontEnd({ clock, random: randomStreams(5) });
    rf.notchFilter.state.isPowered = true;
    rf.notchFilter.state.notches[0] = { ...notch };
    for (let i = 0; i < 60; i++) {
      clock.step();
      rf.update({
        antenna: { isPowered: true, rxCarriers: [], noiseAtLnaK: 50, polarizationDeg: 0, isLoopback: false, isRepositioning: false },
        transmit: { carriers: [carrier(-30, 6e6)], loopbackCarriers: [] },
        gnss: { isSignalAvailable: true, disturbance: null },
        plant: { isLnbSupplyPowered: true, preLnaLossDb: 0, postLnaLossDb: 0 },
      });
    }
    const { a, b } = rf.tapLines();
    expect([rf.coupler.state.tapPointA, rf.coupler.state.tapPointB]).toEqual([TapPoint.TX_IF, TapPoint.RX_IF]);
    expect([a.couplingLossDb, b.couplingLossDb, a.notches.length, b.notches.length]).toEqual([30, 20, 0, 1]);
    expect(a.carriers).toHaveLength(1);
    expect(b.noiseDbm(1e6)).toBeCloseTo(rf.receiveLine().noiseDbm(1e6), 6);
  });
});
