import { cascadeNoise, downconvertIfFrequencyHz, downconvertInvertsSpectrum, noiseFigureDbToTemperatureK, thermalNoisePowerW, wattsToDbm } from 'rftk';
import { amplifierFromDatasheet, compressionDb } from './amplifier-models';
import type { EquipmentContext } from './context';
import { dbToLinearPower, linearPowerToDb } from './db';
import { carrierTransmission, transmissionLossDb } from './filter-response';
import { combinePhaseNoiseDbcHz, FreeRunDrift, type FreeRunDriftMemory, LO_PHASE_NOISE_DBC_HZ, loErrorHz } from './lo-reference';
import { ReferenceLock } from './reference-lock';
import { replaceState } from './restore';
import { SignalOrigin } from './signal-origin';
import type { dB, dBm, IfCarrier, IfFrequency, MHz, RfCarrier, RfFrequency } from './units';

/** Range of local oscillator any LNB model can tune, MHz: C band (about 5150 to 6080) and the Ku oscillators (9750 to 13100). */
export const LNB_LO_MIN_MHZ = 4000;
export const LNB_LO_MAX_MHZ = 14500;

export function clampLnbLoFrequency(mhz: number): number {
  return Math.max(LNB_LO_MIN_MHZ, Math.min(LNB_LO_MAX_MHZ, mhz));
}

/** L-band IF passband of a block downconverter, Hz */
export const LNB_IF_PASSBAND_LOW_HZ = 950e6;
export const LNB_IF_PASSBAND_HIGH_HZ = 2150e6;
/** Passband of a direct-sampling (SDR) front end, Hz, as on common RTL-SDR tuners */
export const DIRECT_SAMPLING_PASSBAND_LOW_HZ = 24e6;
export const DIRECT_SAMPLING_PASSBAND_HIGH_HZ = 1766e6;
/** Skirt beyond each passband edge: -3 dB this far out, falling as a 3rd-order Butterworth */
const PASSBAND_SKIRT_HZ = 25e6;
const PASSBAND_SKIRT_ORDER = 3;
/** A carrier the passband takes more than this off does not reach the IF at all, dB */
const PASSBAND_DROP_DB = 60;

/**
 * BUC loopback test loop: a directional coupler on the BUC output into a fixed pad feeding the LNB input, never the
 * full BUC output into an LNA built for -90 dBm downlinks. 66 dB puts a +16 dBm BUC output at the input P1dB of an
 * LNB with 60 dB gain (-50 dBm).
 */
export const LOOPBACK_COUPLING_DB = 66;
/**
 * Test loop translator. A C-band receive LNB covers about 3.4 to 4.2 GHz and never sees a 6 GHz uplink, so the loop
 * translator mixes the coupled BUC sample down by the satellite's own translation: uplink - 2225 MHz for standard
 * 6/4 GHz C band. `loopTranslationMHz` in the state overrides it.
 */
export const LOOP_TRANSLATION_HZ = 2225e6;
/** Output P1dB of a C-band PLL LNB, dBm, a typical datasheet figure. Input P1dB is this less the gain. Rapp (s = 2) on the total input. */
export const LNB_OUTPUT_P1DB_DBM = 10;
/**
 * Gain ahead of the mixer, dB. The gain trim sits after the LNA, so it moves the IF level and not the noise figure:
 * the mixer's noise is referred through this fixed gain. 40 dB is the bottom of the specified 40 to 65 dB conversion
 * gain, the most mixer noise an in-spec LNB shows. The range is assumed.
 */
export const LNB_FRONT_END_GAIN_DB = 40;
const COMPRESSION_ALARM_DB = 0.5;
const NOISE_TEMPERATURE_ALARM_K = 100;
const NOISE_FIGURE_ALARM_DB = 1.0;
const AMBIENT_C = 25;
const OPERATING_C = 50;

export interface LnbState {
  isPowered: boolean;
  noiseFloor: number; // dBm/Hz
  loFrequency: MHz;
  gain: dB; // 40 to 65
  lnaNoiseFigure: number; // dB (0.3 to 1.2)
  mixerNoiseFigure: number; // dB
  noiseTemperature: number; // K
  noiseTemperatureStabilizationTime: number; // s after power on
  temperature: number; // physical, deg C
  thermalStabilizationTime: number; // s after power on
  frequencyError: number; // LO error, Hz
  isExtRefLocked: boolean;
  /** Keeps the reference from locking until the LNB is power cycled. */
  hasRefLockFault?: boolean;
  /** SDR front end: no mixer, RF passes at its own frequency through a wide passband. */
  isDirectSampling?: boolean;
  /** Gain after a power cycle, dB, for a trim not held in non-volatile memory. Undefined keeps the set gain. */
  powerOnGain?: dB;
  /** Loop translator frequency, MHz. Undefined means LOOP_TRANSLATION_HZ. */
  loopTranslationMHz?: MHz;
}

export interface LnbMemory {
  /** Run time of the last power on. Null for a unit that was already warm when the station was built. */
  powerOnTimestampMs: number | null;
  lastRunMs: number | null;
  /** Gain compression at the last powered update, dB */
  compressionDb: number;
  lockDueMs: number | null;
  drift: FreeRunDriftMemory;
  /** Supply and reference as of the last update, for readings taken between updates. */
  isSupplyPowered: boolean;
  isReferencePresent: boolean;
  isReferenceWarmedUp: boolean;
}

export interface LnbInput {
  /** Receive output of the feed (OMT). */
  rfCarriers: readonly RfCarrier[];
  /** BUC output while the test loop is switched in; empty otherwise. */
  loopbackCarriers: readonly RfCarrier[];
  /** The station's 10 MHz reference. */
  reference: {
    isPresent: boolean;
    isWarmedUp: boolean;
    /** Frequency error as a plain fraction. Used only while the LO is locked to a warmed reference. */
    fractionalFrequencyError: number;
  };
  /** The equipment that feeds the LNB its supply is powered. The power switch is in the state. */
  isSupplyPowered: boolean;
  /** Loss of the receive IF cable, dB */
  ifCableLossDb: number;
}

export type LnbCondition =
  | { code: 'lnb.reference-unlocked' }
  | { code: 'lnb.noise-temperature-high'; noiseTemperatureK: number }
  | { code: 'lnb.noise-figure-degraded'; noiseFigureDb: number }
  | { code: 'lnb.input-overload'; compressionDb: number };

/** An operator command that changed something. */
export type LnbAction = { code: 'lnb.power'; isPowered: boolean };

/** IF passband power response: 1 inside, a Butterworth skirt beyond each edge. */
export function lnbPassbandPower(f: number, lowHz: number, highHz: number): number {
  const beyond = f < lowHz ? lowHz - f : f > highHz ? f - highHz : 0;
  if (beyond === 0) return 1;
  return 1 / (1 + (beyond / PASSBAND_SKIRT_HZ) ** (2 * PASSBAND_SKIRT_ORDER));
}

/**
 * Low noise block downconverter: LNA, mixer and IF passband, with warm-up, reference lock and LO error.
 *
 * The noise temperature eases toward its target by a fixed fraction on every `update`, so one call is one
 * 1/60 s step. The free-running LO walk also draws once per call.
 */
export class Lnb {
  state: LnbState;
  /** IF carriers out of the block. */
  outputs: IfCarrier[] = [];
  /** RF carriers after the LNA. */
  lnaOutputs: RfCarrier[] = [];
  private memory: Omit<LnbMemory, 'lockDueMs' | 'drift'>;
  private readonly lock: ReferenceLock;
  private readonly drift: FreeRunDrift;

  static defaultState(): LnbState {
    return {
      isPowered: true,
      loFrequency: 6080 as MHz,
      gain: 0 as dB,
      // The noise figures, noise temperature and noise floor here are assumed.
      lnaNoiseFigure: 0.6,
      mixerNoiseFigure: 16.0,
      noiseTemperature: 45,
      noiseTemperatureStabilizationTime: 150,
      temperature: 25,
      thermalStabilizationTime: 150,
      frequencyError: 0,
      isExtRefLocked: true,
      noiseFloor: -140,
    };
  }

  constructor(
    private readonly ctx: EquipmentContext,
    state: Partial<LnbState> = {},
    memory?: LnbMemory,
  ) {
    this.state = { ...Lnb.defaultState(), ...state };
    this.lock = new ReferenceLock(ctx);
    // A PLL LNB without its reference free-runs: 20 ppm start, 5 ppm per root hour, 200 ppm bound.
    this.drift = new FreeRunDrift(() => ctx.random('lnb'), 5, 20, 200);
    this.memory = this.loadMemory(memory);
  }

  /** Puts a snapshot back. The last outputs stay until the next step. */
  restore(saved: { state: LnbState; memory?: LnbMemory }): void {
    replaceState(this.state, { ...Lnb.defaultState(), ...saved.state });
    this.memory = this.loadMemory(saved.memory);
  }

  private loadMemory(saved?: LnbMemory): Omit<LnbMemory, 'lockDueMs' | 'drift'> {
    const { lockDueMs, drift, ...own } = saved ?? {
      powerOnTimestampMs: null,
      lastRunMs: null,
      compressionDb: 0,
      lockDueMs: null,
      drift: { isRunning: false, ppm: 0 },
      isSupplyPowered: true,
      isReferencePresent: true,
      isReferenceWarmedUp: true,
    };
    this.lock.restore({ lockDueMs });
    this.drift.restore(drift);
    return own;
  }

  snapshot(): { state: LnbState; memory: LnbMemory } {
    return { state: { ...this.state }, memory: { ...this.memory, ...this.lock.snapshot(), drift: this.drift.snapshot() } };
  }

  /** The power switch. A power cycle clears a lock fault and restarts warm-up. */
  setPower(isPowered: boolean): LnbAction | null {
    const wasPowered = this.state.isPowered;
    this.state.isPowered = isPowered;
    if (isPowered) {
      this.memory.powerOnTimestampMs = this.ctx.clock.runMs();
      if (!wasPowered && this.state.hasRefLockFault) this.state.hasRefLockFault = false;
      if (!wasPowered && this.state.powerOnGain !== undefined) this.state.gain = this.state.powerOnGain;
    } else {
      this.memory.powerOnTimestampMs = null;
    }
    return isPowered === wasPowered ? null : { code: 'lnb.power', isPowered };
  }

  /** A reference pull-in was under way at the last update. Not in the memory: pass it back to `resume`. */
  get isPullingIn(): boolean {
    return this.lock.isAcquiring;
  }

  /** After a restore. */
  resume(isPullingIn: boolean): void {
    this.lock.resume(isPullingIn);
  }

  /** Advances the LNB by one 1/60 s step. */
  update(input: LnbInput): void {
    const { state, memory } = this;
    const now = this.ctx.clock.runMs();
    const dtS = memory.lastRunMs !== null && now >= memory.lastRunMs ? (now - memory.lastRunMs) / 1000 : 0;
    memory.lastRunMs = now;
    memory.isSupplyPowered = input.isSupplyPowered;
    memory.isReferencePresent = input.reference.isPresent;
    memory.isReferenceWarmedUp = input.reference.isWarmedUp;

    this.updateTemperature();
    this.updateNoiseTemperature();
    this.updateLock();
    this.updateFrequencyError(dtS, input.reference.fractionalFrequencyError);

    if (!this.isLivePowered) {
      this.lnaOutputs = [];
      this.outputs = [];
      return;
    }

    const rf = this.rfInputs(input);
    memory.compressionDb = this.compressionFor(rf);
    this.lnaOutputs = rf.map((c) => ({ ...c, power: (c.power + state.gain - memory.compressionDb) as dBm, origin: SignalOrigin.LOW_NOISE_AMPLIFIER }));

    const lowHz = state.isDirectSampling ? DIRECT_SAMPLING_PASSBAND_LOW_HZ : LNB_IF_PASSBAND_LOW_HZ;
    const highHz = state.isDirectSampling ? DIRECT_SAMPLING_PASSBAND_HIGH_HZ : LNB_IF_PASSBAND_HIGH_HZ;
    const loPhaseNoise = state.isDirectSampling ? undefined : this.loPhaseNoiseDbcHz;
    const outputs: IfCarrier[] = [];
    for (const c of this.lnaOutputs) {
      const frequency = this.calculateIfFrequency(c.frequency);
      // A carrier pays the overlap of the passband with its spectrum; one the skirts bury is not there at all.
      const lossDb = transmissionLossDb(carrierTransmission(frequency, c.bandwidth, (f) => lnbPassbandPower(f, lowHz, highHz)));
      if (lossDb > PASSBAND_DROP_DB) continue;
      outputs.push({
        ...c,
        frequency,
        power: (c.power - lossDb - input.ifCableLossDb) as dBm,
        phaseNoiseDbcHz: combinePhaseNoiseDbcHz(c.phaseNoiseDbcHz, loPhaseNoise),
        // Toggles, so an inversion already in the signal cancels.
        isSpectrumInverted: this.isSpectrumInverted(c.frequency) !== !!c.isSpectrumInverted,
        origin: SignalOrigin.LOW_NOISE_BLOCK,
      });
    }
    this.outputs = outputs;
  }

  /** What arrives at the LNA: the feed's carriers and, through coupler and translator, the test loop. */
  rfInputs(input: Pick<LnbInput, 'rfCarriers' | 'loopbackCarriers'>): RfCarrier[] {
    const translationHz = this.loopTranslationHz;
    const loop = input.loopbackCarriers.map((c) => ({
      ...c,
      frequency: (c.frequency - translationHz) as RfFrequency,
      power: (c.power - LOOPBACK_COUPLING_DB) as dBm,
    }));
    return [...input.rfCarriers, ...loop];
  }

  get loopTranslationHz(): number {
    const mhz = this.state.loopTranslationMHz;
    return mhz !== undefined && mhz > 0 ? mhz * 1e6 : LOOP_TRANSLATION_HZ;
  }

  /** The power switch and the supply. */
  get isLivePowered(): boolean {
    return this.state.isPowered && this.memory.isSupplyPowered;
  }

  get isAcquiringReference(): boolean {
    return this.lock.isAcquiring;
  }

  /** Gain compression at the last powered update, dB. 0 when linear. */
  get compressionDb(): number {
    return this.memory.compressionDb;
  }

  /** Phase-noise plateau of the LO, dBc/Hz. */
  get loPhaseNoiseDbcHz(): number {
    return this.isLoDisciplined() ? LO_PHASE_NOISE_DBC_HZ.locked : LO_PHASE_NOISE_DBC_HZ.lnbUnlocked;
  }

  /** Seconds since the last power on. Infinity for a unit that started warm. */
  get secondsSincePowerOn(): number {
    if (!this.isLivePowered) return 0;
    if (this.memory.powerOnTimestampMs === null) return Number.POSITIVE_INFINITY;
    return Math.max(0, (this.ctx.clock.runMs() - this.memory.powerOnTimestampMs) / 1000);
  }

  isThermallyStable(): boolean {
    if (!this.isLivePowered) return false;
    return this.secondsSincePowerOn >= Math.max(this.state.thermalStabilizationTime, this.state.noiseTemperatureStabilizationTime);
  }

  calculateIfFrequency(rfFrequency: RfFrequency): IfFrequency {
    if (this.state.isDirectSampling) return rfFrequency as number as IfFrequency;
    // The mixer gives |RF - LO| on either side of the LO. The feed's receive band removes the image before it.
    const loHz = this.effectiveLoHz();
    // Outside rftk's domain (a 0 Hz carrier or LO): the plain difference.
    if (!(rfFrequency > 0 && loHz > 0)) return Math.abs(rfFrequency - loHz) as IfFrequency;
    return downconvertIfFrequencyHz({ rfHz: rfFrequency, loHz }) as IfFrequency;
  }

  /** An LO above the carrier mirrors the spectrum. Demodulators detect it, so it costs no lock. */
  isSpectrumInverted(rfFrequency: RfFrequency): boolean {
    const loHz = this.effectiveLoHz();
    if (this.state.isDirectSampling || !(rfFrequency > 0 && loHz > 0)) return false;
    return downconvertInvertsSpectrum({ rfHz: rfFrequency, loHz });
  }

  /** The LNB's own noise in `bandwidthHz`, dBm at its input. Sky, ground and feed noise are not in it. */
  getNoiseFloor(bandwidthHz: number): number {
    return wattsToDbm(thermalNoisePowerW({ temperatureK: this.state.noiseTemperature, bandwidthHz }));
  }

  getTotalGain(): number {
    return this.isLivePowered ? this.state.gain : -100;
  }

  getOutputPower(inputPowerDbm: number): number {
    return this.isLivePowered ? inputPowerDbm + this.state.gain : -120;
  }

  /** What is wrong now, as codes. None while unpowered. */
  conditions(): LnbCondition[] {
    if (!this.isLivePowered) return [];
    const { state } = this;
    const found: LnbCondition[] = [];
    if (!state.isExtRefLocked && this.memory.isReferencePresent) found.push({ code: 'lnb.reference-unlocked' });
    if (state.noiseTemperature > NOISE_TEMPERATURE_ALARM_K) found.push({ code: 'lnb.noise-temperature-high', noiseTemperatureK: state.noiseTemperature });
    if (state.lnaNoiseFigure > NOISE_FIGURE_ALARM_DB) found.push({ code: 'lnb.noise-figure-degraded', noiseFigureDb: state.lnaNoiseFigure });
    if (this.memory.compressionDb >= COMPRESSION_ALARM_DB) found.push({ code: 'lnb.input-overload', compressionDb: this.memory.compressionDb });
    return found;
  }

  private isLoDisciplined(): boolean {
    return this.state.isExtRefLocked && this.memory.isReferencePresent && this.memory.isReferenceWarmedUp;
  }

  private effectiveLoHz(): number {
    return this.state.loFrequency * 1e6 + this.state.frequencyError;
  }

  /** A synthesiser without the switch or the supply cannot hold lock. */
  private updateLock(): void {
    const isFaulted = !!this.state.hasRefLockFault;
    // A fault reads as unpowered to the lock: a pull-in that ends now is spent, and none starts.
    this.state.isExtRefLocked = this.lock.update({
      isPowered: this.isLivePowered && !isFaulted,
      isReferencePresent: this.memory.isReferencePresent,
      isLocked: this.state.isExtRefLocked,
    });
  }

  private updateTemperature(): void {
    const { state, memory } = this;
    if (!this.isLivePowered) {
      state.temperature = AMBIENT_C;
      return;
    }
    if (memory.powerOnTimestampMs === null) {
      state.temperature = OPERATING_C;
      return;
    }
    const elapsedS = (this.ctx.clock.runMs() - memory.powerOnTimestampMs) / 1000;
    const settleS = state.thermalStabilizationTime;
    // Time constant of a third of the settling time: about 95 % there at the end of it.
    state.temperature = elapsedS < settleS ? AMBIENT_C + (OPERATING_C - AMBIENT_C) * (1 - Math.exp(-elapsedS / (settleS / 3))) : OPERATING_C;
  }

  /** Noise starts at twice nominal after power on and eases toward its target by a fixed fraction per step. */
  private updateNoiseTemperature(): void {
    const { state, memory } = this;
    if (!this.isLivePowered) {
      state.noiseTemperature = 290;
      return;
    }

    const nominalK = this.nominalNoiseTemperatureK();
    let targetK = nominalK;
    if (memory.powerOnTimestampMs !== null) {
      const elapsedS = (this.ctx.clock.runMs() - memory.powerOnTimestampMs) / 1000;
      const settleS = state.noiseTemperatureStabilizationTime;
      if (elapsedS < settleS) {
        const initialK = nominalK * 2;
        targetK = nominalK + (initialK - nominalK) * Math.exp(-elapsedS / (settleS / 3));
      }
    }

    // Per call, not per second: large steps close faster than thermal drift.
    const smoothing = Math.abs(targetK - state.noiseTemperature) > 100 ? 0.1 : 0.005;
    state.noiseTemperature += (targetK - state.noiseTemperature) * smoothing;
  }

  /** LNA and mixer by Friis, referred to the LNA input, K. */
  private nominalNoiseTemperatureK(): number {
    const { lnaNoiseFigure, mixerNoiseFigure } = this.state;
    if (Number.isFinite(lnaNoiseFigure) && lnaNoiseFigure >= 0 && Number.isFinite(mixerNoiseFigure) && mixerNoiseFigure >= 0) {
      return cascadeNoise([
        { gainDb: LNB_FRONT_END_GAIN_DB, noiseTemperatureK: noiseFigureDbToTemperatureK(lnaNoiseFigure) },
        { gainDb: 0, noiseTemperatureK: noiseFigureDbToTemperatureK(mixerNoiseFigure) },
      ]).noiseTemperatureK;
    }
    // rftk rejects negative or non-finite noise figures. A running model carries on with the plain formula.
    const total = 10 ** (lnaNoiseFigure / 10) + (10 ** (mixerNoiseFigure / 10) - 1) / 10 ** (LNB_FRONT_END_GAIN_DB / 10);
    return 290 * (total - 1);
  }

  private updateFrequencyError(dtS: number, referenceError: number): void {
    const loHz = this.state.loFrequency * 1e6;
    if (this.isLoDisciplined()) {
      this.drift.stop();
      this.state.frequencyError = loErrorHz(loHz, referenceError);
      return;
    }
    // Free running: the random walk plus 0.5 ppm per deg C away from the operating point (cold reads low).
    this.drift.start();
    this.drift.step(dtS);
    const temperaturePpm = (this.state.temperature - OPERATING_C) * 0.5;
    this.state.frequencyError = loErrorHz(loHz, (this.drift.ppm + temperaturePpm) / 1e6);
  }

  /** Compression the total input drives the LNB into, dB. Every carrier pays it. */
  private compressionFor(inputs: readonly RfCarrier[]): number {
    if (this.state.isDirectSampling || inputs.length === 0) return 0;
    const totalMw = inputs.reduce((sum, c) => sum + dbToLinearPower(c.power), 0);
    if (!(totalMw > 0)) return 0;
    const totalDbm = linearPowerToDb(totalMw);
    // Far under P1dB the amplifier is linear.
    if (totalDbm + this.state.gain < LNB_OUTPUT_P1DB_DBM - 20) return 0;
    return Math.max(0, compressionDb(amplifierFromDatasheet('rapp', this.state.gain, LNB_OUTPUT_P1DB_DBM), totalDbm));
  }
}
