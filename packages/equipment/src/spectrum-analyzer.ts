/**
 * The spectrum analyzer: which bandwidths it uses, its own noise, and the trace it shows for the lines it is coupled to.
 *
 * The trace has a value for each point of the display. A carrier is read through the Gaussian resolution filter, so a
 * filter wider than the carrier reads its total power and a narrower one its density. Noise is added as power, and the
 * detector then reads it as a real one does.
 */
import {
  analyzerNoiseFloorDbm,
  fieldRatioToDb,
  gaussianRbwNoiseBandwidthHz,
  gaussianRbwRaisedCosineTraceDbm,
  phaseNoiseProfileLevelDbcHz,
  standardNormalCdf,
} from 'rftk';
import type { RandomStream } from './context';
import { dbToLinearPower, linearPowerToDb } from './db';
import { PHASE_NOISE_CORNER_HZ } from './lo-reference';
import { DVB_S2_ROLL_OFF } from './modcod';
import { type NotchConfig, notchSetResponse } from './notch-filter';
import type { IfCarrier, RfCarrier } from './units';

export type SpectrumDetector = 'sample' | 'peak' | 'average';

/** Noise figure of the instrument without a preamplifier, dB. */
export const DEFAULT_ANALYZER_NF_DB = 22;
/** Automatic video bandwidth as a fraction of the resolution bandwidth. */
export const AUTO_VBW_RATIO = 0.1;
/** Most span over resolution bandwidth one acquisition resolves. The number of FFT bins limits it. */
export const MAX_SPAN_TO_RBW = 10_000;
const MAX_RBW_HZ = 10e6;
/** Averages per point beyond this change nothing you can see. */
const MAX_VIDEO_AVERAGES = 16;
/** Phase noise lower than this stays under every noise floor, dBc/Hz. */
const SKIRT_MIN_DBC_HZ = -85;

/** Automatic resolution bandwidth: about span / 300, rounded down to the 1-3-10 sequence. */
export function autoRbwHz(spanHz: number): number {
  const target = Math.max(1, spanHz / 300);
  const decade = 10 ** Math.floor(Math.log10(target));
  return Math.min(MAX_RBW_HZ, Math.max(1, (target / decade >= 3 ? 3 : 1) * decade));
}

/** The narrowest resolution bandwidth a span allows, rounded up to the 1-3-10 sequence. */
export function minRbwForSpanHz(spanHz: number): number {
  const target = Math.max(1, spanHz / MAX_SPAN_TO_RBW);
  const decade = 10 ** Math.floor(Math.log10(target));
  const ratio = target / decade;
  let step = 10;
  if (ratio <= 1 + 1e-9) step = 1;
  else if (ratio <= 3 + 1e-9) step = 3;
  return Math.min(MAX_RBW_HZ, step * decade);
}

export interface AnalyzerBandwidths {
  rbwHz: number;
  vbwHz: number;
  /** Noise bandwidth of the resolution filter. */
  noiseBandwidthHz: number;
  /** The set resolution bandwidth is too narrow for the span, so a wider one is in use. */
  isRbwLimited: boolean;
}

/** The bandwidths in use for a span. Null settings are automatic. */
export function analyzerBandwidths(spanHz: number, setRbwHz: number | null, setVbwHz: number | null): AnalyzerBandwidths {
  const narrowestHz = minRbwForSpanHz(spanHz);
  const rbwHz = setRbwHz === null ? autoRbwHz(spanHz) : Math.max(setRbwHz, narrowestHz);
  return {
    rbwHz,
    vbwHz: setVbwHz ?? rbwHz * AUTO_VBW_RATIO,
    noiseBandwidthHz: gaussianRbwNoiseBandwidthHz(rbwHz),
    isRbwLimited: setRbwHz !== null && setRbwHz < narrowestHz,
  };
}

/** One line the analyzer is coupled to. `RfFrontEnd.tapLines` makes it. */
export interface AnalyzerLine {
  carriers: readonly (IfCarrier | RfCarrier)[];
  /** Noise on the line in any bandwidth, dBm. -Infinity for none. */
  noiseDbm(bandwidthHz: number): number;
  /** Loss of the coupler, dB. The display corrects for it, so it raises the instrument's own noise instead. */
  couplingLossDb: number;
  /** Enabled notches ahead of this point of the line. */
  notches: readonly NotchConfig[];
}

/** The instrument's own noise as displayed, dBm. With two lines the smaller coupling loss counts. */
export function instrumentNoiseDbm(lines: readonly AnalyzerLine[], noiseBandwidthHz: number, noiseFigureDb = DEFAULT_ANALYZER_NF_DB): number {
  const floorDbm = analyzerNoiseFloorDbm({ noiseFigureDb: Math.max(0, noiseFigureDb), noiseBandwidthHz });
  return lines.length === 0 ? floorDbm : floorDbm + Math.min(...lines.map((line) => line.couplingLossDb));
}

export interface SpectrumSweep {
  startHz: number;
  stopHz: number;
  rbwHz: number;
  vbwHz: number;
  detector: SpectrumDetector;
  lines: readonly AnalyzerLine[];
  /** The instrument's own noise in the resolution filter (`instrumentNoiseDbm`). */
  instrumentNoiseDbm: number;
  /** Nothing in the trace reads lower. */
  lowestDbm: number;
}

/** The trace on the display. One sweep replaces it. */
export class SpectrumTrace {
  /** What the display shows, dBm. */
  combinedDbm: Float32Array;
  /** The noise alone, dBm. */
  noiseDbm: Float32Array;
  /** The mean power of the carriers alone, dBm. -Infinity where there is none. */
  signalDbm: Float32Array;
  private signalMw: Float64Array;
  private noiseMw: Float64Array;
  private lineMw: Float64Array;

  constructor(points: number) {
    this.combinedDbm = new Float32Array(points);
    this.noiseDbm = new Float32Array(points);
    this.signalDbm = new Float32Array(points);
    this.signalMw = new Float64Array(points);
    this.noiseMw = new Float64Array(points);
    this.lineMw = new Float64Array(points);
  }

  get points(): number {
    return this.combinedDbm.length;
  }

  /** `random` draws the noise, so two traces from the same stream position are equal. */
  sweep(sweep: SpectrumSweep, random: RandomStream): void {
    this.signalMw.fill(0);
    this.noiseMw.fill(dbToLinearPower(sweep.instrumentNoiseDbm));
    for (const line of sweep.lines) this.addLine(sweep, line);
    this.detect(sweep, random);
  }

  private addLine(sweep: SpectrumSweep, line: AnalyzerLine): void {
    const { startHz, stopHz, rbwHz } = sweep;
    const { points, lineMw } = this;
    const stepHz = (stopHz - startHz) / points;
    const isVisible = stepHz > 0;
    const enbwHz = gaussianRbwNoiseBandwidthHz(rbwHz);
    const lineNoiseDbm = line.noiseDbm(enbwHz);
    const lineNoiseMw = Number.isFinite(lineNoiseDbm) ? dbToLinearPower(lineNoiseDbm) : 0;
    const hasNotch = isVisible && line.notches.length > 0;

    lineMw.fill(0);
    if (isVisible) {
      for (const carrier of line.carriers) {
        // The notch is applied to the drawn line below, so its loss comes off the carrier's level first.
        const powerDbm = carrier.power + (hasNotch ? (carrier.notchLossDb ?? 0) : 0);
        this.addCarrier(sweep, stepHz, enbwHz, carrier, powerDbm);
      }
    }
    const response = hasNotch ? notchSetResponse(line.notches) : null;
    for (let x = 0; x < points; x++) {
      const factor = response ? response(startHz + (x + 0.5) * stepHz) : 1;
      this.signalMw[x] += lineMw[x] * factor;
      this.noiseMw[x] += lineNoiseMw * factor;
    }
  }

  private addCarrier({ startHz, stopHz, rbwHz }: SpectrumSweep, stepHz: number, enbwHz: number, carrier: IfCarrier | RfCarrier, powerDbm: number): void {
    const powerMw = dbToLinearPower(powerDbm);
    // Also skips NaN.
    if (!(powerMw > 0)) return;
    const { points, lineMw } = this;
    const centerHz = carrier.frequency as number;
    // An unmodulated carrier is a line: only the filter's own shape shows.
    const occupiedHz = (carrier.modulation as string) === 'CW' ? 0 : Math.max(0, carrier.bandwidth);
    const symbolRateHz = occupiedHz / (1 + DVB_S2_ROLL_OFF);
    const rbwSigmaHz = rbwHz / (2 * Math.sqrt(2 * Math.LN2));
    const sigmaHz = Math.hypot(rbwSigmaHz, (DVB_S2_ROLL_OFF * symbolRateHz) / 2.56);
    const reachHz = symbolRateHz / 2 + 5 * sigmaHz;
    const first = Math.max(0, Math.floor((centerHz - reachHz - startHz) / stepHz));
    const last = Math.min(points - 1, Math.ceil((centerHz + reachHz - startHz) / stepHz));
    if (last >= first) {
      const firstHz = startHz + (first + 0.5) * stepHz;
      if (symbolRateHz > 0 && [symbolRateHz, powerDbm, centerHz, firstHz].every(Number.isFinite)) {
        const trace = gaussianRbwRaisedCosineTraceDbm({
          signalPowerDbm: powerDbm,
          symbolRateHz,
          rollOff: DVB_S2_ROLL_OFF,
          rbwHz,
          startOffsetHz: firstHz - centerHz,
          stepHz,
          count: last - first + 1,
        });
        for (let i = 0; i < trace.length; i++) lineMw[first + i] += dbToLinearPower(trace[i]);
      } else {
        for (let x = first; x <= last; x++) {
          lineMw[x] += resolutionFilterPowerMw({ powerMw, offsetHz: startHz + (x + 0.5) * stepHz - centerHz, symbolRateHz, rbwSigmaHz, sigmaHz });
        }
      }
    }
    this.addPhaseNoise(startHz, stopHz, stepHz, enbwHz, carrier.phaseNoiseDbcHz, powerMw, centerHz, occupiedHz / 2);
  }

  /** The skirts of an oscillator without lock: flat to the corner, then 20 dB less for each decade. */
  private addPhaseNoise(
    startHz: number, stopHz: number, stepHz: number, enbwHz: number, plateauDbcHz: number | undefined, powerMw: number, centerHz: number, halfBandwidthHz: number
  ): void {
    if (plateauDbcHz === undefined || !(plateauDbcHz >= SKIRT_MIN_DBC_HZ)) return;
    const farHz = Math.max(Math.abs(startHz - centerHz), Math.abs(stopHz - centerHz)) - halfBandwidthHz;
    const points = [
      { offsetHz: PHASE_NOISE_CORNER_HZ, levelDbcHz: plateauDbcHz },
      { offsetHz: farHz, levelDbcHz: plateauDbcHz - fieldRatioToDb(Math.max(1, farHz / PHASE_NOISE_CORNER_HZ)) },
    ];
    const plateau = dbToLinearPower(plateauDbcHz);
    for (let x = 0; x < this.points; x++) {
      const offsetHz = Math.abs(startHz + (x + 0.5) * stepHz - centerHz) - halfBandwidthHz;
      if (offsetHz <= 0) continue;
      const density = offsetHz > PHASE_NOISE_CORNER_HZ ? dbToLinearPower(phaseNoiseProfileLevelDbcHz({ points, offsetHz: Math.min(offsetHz, farHz) })) : plateau;
      this.lineMw[x] += powerMw * density * enbwHz;
    }
  }

  /**
   * A log detector reads noise 2.51 dB under its power with a standard deviation of 5.57 dB. The video filter averages
   * rbw / vbw such readings in dB. The average detector averages power, so it has no such error. A point covers
   * several resolution cells on a wide span: the peak detector shows the largest of them.
   */
  private detect({ startHz, stopHz, rbwHz, vbwHz, detector, lowestDbm }: SpectrumSweep, random: RandomStream): void {
    const { points, signalMw, noiseMw } = this;
    const cells = Math.max(1, (stopHz - startHz) / points / rbwHz);
    const averages = Math.max(1, Math.min(MAX_VIDEO_AVERAGES, Math.round(rbwHz / vbwHz)));
    const atLeast = (dbm: number) => (Number.isFinite(dbm) ? Math.max(lowestDbm, dbm) : lowestDbm);

    for (let x = 0; x < points; x++) {
      let combinedDbm = 0;
      let noiseDbm = 0;
      if (detector === 'average') {
        let sum = 0;
        for (let i = 0; i < averages; i++) sum += meanOfCells(random, cells);
        combinedDbm = 10 * Math.log10(signalMw[x] + (noiseMw[x] * sum) / averages);
        noiseDbm = 10 * Math.log10((noiseMw[x] * sum) / averages);
      } else {
        for (let i = 0; i < averages; i++) {
          const noise = noiseMw[x] * (detector === 'peak' ? largestOfCells(random, cells) : oneCell(random));
          combinedDbm += 10 * Math.log10(signalMw[x] + noise);
          noiseDbm += 10 * Math.log10(noise);
        }
        combinedDbm /= averages;
        noiseDbm /= averages;
      }
      this.combinedDbm[x] = atLeast(combinedDbm);
      this.noiseDbm[x] = atLeast(noiseDbm);
      this.signalDbm[x] = linearPowerToDb(signalMw[x]);
    }
  }
}

/**
 * Power in a Gaussian resolution filter `offsetHz` away from a carrier: the carrier's band convolved with the filter.
 * `sigmaHz` is the filter's sigma together with that of the roll-off.
 */
export function resolutionFilterPowerMw(p: { powerMw: number; offsetHz: number; symbolRateHz: number; rbwSigmaHz: number; sigmaHz: number }): number {
  const { powerMw, offsetHz, symbolRateHz, rbwSigmaHz, sigmaHz } = p;
  // Far narrower than the filter: the filter's own shape, within 0.02 %.
  if (symbolRateHz < sigmaHz * 0.05) return powerMw * (rbwSigmaHz / sigmaHz) * Math.exp(-(offsetHz ** 2) / (2 * sigmaHz ** 2));
  const half = symbolRateHz / 2;
  const share = standardNormalCdf((offsetHz + half) / sigmaHz) - standardNormalCdf((offsetHz - half) / sigmaHz);
  return (powerMw / symbolRateHz) * rbwSigmaHz * Math.sqrt(2 * Math.PI) * share;
}

/** Noise power in one resolution cell over its mean. */
const oneCell = (random: RandomStream): number => -Math.log(1 - random.next() * 0.999999);

/** The largest of `cells` draws. `cells` may have a fraction. */
const largestOfCells = (random: RandomStream, cells: number): number => -Math.log(1 - (random.next() * 0.999999) ** (1 / cells));

/** The mean of `cells` draws, taken as normally distributed. */
function meanOfCells(random: RandomStream, cells: number): number {
  const u1 = Math.max(1e-12, random.next());
  const u2 = random.next();
  return Math.max(0.01, 1 + (Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2)) / Math.sqrt(cells));
}
