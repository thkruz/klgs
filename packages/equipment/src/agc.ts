import type { Clock } from './context';
import { dbToLinearPower, linearPowerToDb } from './db';
import { replaceState } from './restore';
import { SignalOrigin } from './signal-origin';
import type { dB, dBm, IfCarrier } from './units';

export interface AgcState {
  isPowered: boolean;
  isBypassed: boolean;
  /** Output level the loop holds, dBm. */
  targetLevel: dBm;
  /** Gain applied now, dB. Negative is attenuation. */
  currentGain: dB;
  /** Detector reading before the gain, dBm. */
  inputPower: dBm;
  /** Detector reading after the gain, dBm. */
  outputPower: dBm;
  /** Time constant for reducing gain, ms. */
  attackTime: number;
  /** Time constant for raising gain, ms. */
  releaseTime: number;
  maxGain: dB;
  minGain: dB;
}

/** Loop memory that is not a reading. Save it with the state, or a restore during a hang loses the hang. */
export interface AgcMemory {
  isLevelled: boolean;
  hangStartMs: number | null;
  isNoiseOnly: boolean;
  noiseOnlySinceMs: number | null;
}

export interface AgcInput {
  carriers: readonly IfCarrier[];
  /** Noise in the IF passband before the AGC gain, mW. Noise measured after the gain would feed the loop its own output. */
  noiseMw: number;
  /** The LNB and IF filter ahead of the loop both have power. */
  isInputPowered: boolean;
  /** The antenna is stowing or slewing, so an empty passband is expected. */
  isRepositioning: boolean;
  /** False: the unit has no supply and passes nothing, bypassed or not. Default true. */
  hasSupply?: boolean;
}

export type AgcStatus = 'active' | 'bypassed' | 'no-supply' | 'no-input' | 'at-max' | 'at-min';
export type AgcCondition = { code: 'agc.no-supply' | 'agc.noise-only' } | { code: 'agc.max-gain' | 'agc.min-gain'; gainDb: number };

const DETECTOR_FLOOR_DBM = -120;
const NOISE_ONLY_MARGIN_DB = 0.5;
const NOISE_ONLY_HOLD_MS = 1000;
const HANG_MS = 2000;
const HANG_THRESHOLD_DB = 1;
const LIMIT_MARGIN_DB = 0.5;
/** Loop step, ms. The host calls `update` 60 times per simulated second. */
const STEP_MS = 16.67;

function initialMemory(): AgcMemory {
  return { isLevelled: false, hangStartMs: null, isNoiseOnly: false, noiseOnlySinceMs: null };
}

function detectorReading(mw: number): dBm {
  return (mw > 0 ? Math.max(DETECTOR_FLOOR_DBM, linearPowerToDb(mw)) : DETECTOR_FLOOR_DBM) as dBm;
}

/**
 * Automatic gain control on the whole IF passband. The detector measures carriers and noise together and cannot tell a
 * wanted carrier from interference. After levelling, a large drop in input holds the gain for 2 s before it rises.
 */
export class Agc {
  state: AgcState;
  outputs: IfCarrier[] = [];
  private memory: AgcMemory = initialMemory();
  private isInputPowered = true;
  private isRepositioning = false;
  private hasSupply = true;

  static defaultState(): AgcState {
    return {
      isPowered: true,
      isBypassed: false,
      targetLevel: -30 as dBm,
      currentGain: 0 as dB,
      inputPower: -100 as dBm,
      outputPower: -100 as dBm,
      attackTime: 10,
      releaseTime: 100,
      maxGain: 30 as dB,
      minGain: -30 as dB,
    };
  }

  constructor(
    private readonly clock: Clock,
    state: AgcState = Agc.defaultState(),
    memory?: AgcMemory,
  ) {
    this.state = state;
    if (memory) this.memory = { ...memory };
  }

  snapshot(): { state: AgcState; memory: AgcMemory } {
    return { state: { ...this.state }, memory: { ...this.memory } };
  }

  /** Puts a snapshot back. The last outputs and input flags stay until the next step. */
  restore(saved: { state: AgcState; memory?: AgcMemory }): void {
    replaceState(this.state, saved.state);
    this.memory = saved.memory ? { ...saved.memory } : initialMemory();
  }

  get isNoiseOnly(): boolean {
    return this.memory.isNoiseOnly;
  }

  /** After a restore: the input flags of the last step, which readings taken before the next one use. */
  resume(flags: Pick<AgcInput, 'isInputPowered' | 'isRepositioning' | 'hasSupply'>): void {
    this.isInputPowered = flags.isInputPowered;
    this.isRepositioning = flags.isRepositioning;
    this.hasSupply = flags.hasSupply ?? true;
  }

  /** Advances the loop by one step. Call it once per step, after the stage before it. */
  update(input: AgcInput): void {
    const { state, memory } = this;
    this.isInputPowered = input.isInputPowered;
    this.isRepositioning = input.isRepositioning;
    this.hasSupply = input.hasSupply ?? true;
    if (!this.hasSupply) return this.goDead();
    const noiseMw = input.isInputPowered ? input.noiseMw : 0;
    const carriersMw = input.carriers.reduce((sum, c) => sum + dbToLinearPower(c.power), 0);
    state.inputPower = detectorReading(carriersMw + noiseMw);
    memory.isNoiseOnly = noiseMw > 0 && carriersMw < noiseMw * (dbToLinearPower(NOISE_ONLY_MARGIN_DB) - 1);
    this.trackNoiseOnly();

    if (state.isBypassed) {
      memory.isLevelled = false;
      memory.hangStartMs = null;
      state.currentGain = 0 as dB;
      state.outputPower = state.inputPower;
      this.outputs = input.carriers.map((c) => ({ ...c, origin: SignalOrigin.AGC }));
      return;
    }

    const wanted = state.targetLevel - state.inputPower;
    const timeConstant = wanted < state.currentGain ? state.attackTime : state.releaseTime;
    if (!this.isHanging(wanted)) {
      state.currentGain = (state.currentGain + (wanted - state.currentGain) * (1 - Math.exp(-STEP_MS / timeConstant))) as dB;
    }
    // Judged before the limits: a loop held at a rail is not levelled.
    memory.isLevelled = Math.abs(wanted - state.currentGain) <= HANG_THRESHOLD_DB;
    state.currentGain = Math.max(state.minGain, Math.min(state.maxGain, state.currentGain)) as dB;

    this.outputs = input.carriers.map((c) => ({ ...c, power: (c.power + state.currentGain) as dBm, origin: SignalOrigin.AGC }));
    const outMw = this.outputs.reduce((sum, c) => sum + dbToLinearPower(c.power), 0) + noiseMw * dbToLinearPower(state.currentGain);
    state.outputPower = detectorReading(outMw);
  }

  status(): AgcStatus {
    const { state } = this;
    if (!this.hasSupply) return 'no-supply';
    if (state.isBypassed) return 'bypassed';
    if (!this.isInputPowered) return 'no-input';
    if (state.currentGain >= state.maxGain - LIMIT_MARGIN_DB) return 'at-max';
    if (state.currentGain <= state.minGain + LIMIT_MARGIN_DB) return 'at-min';
    return 'active';
  }

  /** What is wrong now, as codes. A product supplies the wording. */
  conditions(): AgcCondition[] {
    const { state } = this;
    if (!this.hasSupply) return [{ code: 'agc.no-supply' }];
    if (state.isBypassed || !this.isInputPowered) return [];
    const found: AgcCondition[] = [];
    if (this.memory.isNoiseOnly) {
      if (this.isNoiseOnlyHeld()) found.push({ code: 'agc.noise-only' });
    } else if (!this.isRepositioning && state.currentGain >= state.maxGain - LIMIT_MARGIN_DB) {
      found.push({ code: 'agc.max-gain', gainDb: state.currentGain });
    }
    if (!this.isRepositioning && state.currentGain <= state.minGain + LIMIT_MARGIN_DB) found.push({ code: 'agc.min-gain', gainDb: state.currentGain });
    return found;
  }

  /** Without a supply the detector, the loop and the output are dead. The loop starts again when the supply returns. */
  private goDead(): void {
    const { state } = this;
    this.memory = initialMemory();
    state.currentGain = 0 as dB;
    state.inputPower = detectorReading(0);
    state.outputPower = detectorReading(0);
    this.outputs = [];
  }

  private trackNoiseOnly(): void {
    const { memory } = this;
    if (!memory.isNoiseOnly) {
      memory.noiseOnlySinceMs = null;
      return;
    }
    const now = this.clock.runMs();
    // A host may reset its clock. Start the spell again rather than wait for the old time.
    if (memory.noiseOnlySinceMs === null || now < memory.noiseOnlySinceMs) memory.noiseOnlySinceMs = now;
  }

  private isNoiseOnlyHeld(): boolean {
    if (this.memory.noiseOnlySinceMs === null) return false;
    const held = this.clock.runMs() - this.memory.noiseOnlySinceMs;
    return held < 0 || held >= NOISE_ONLY_HOLD_MS;
  }

  private isHanging(wanted: number): boolean {
    const { memory, state } = this;
    const isBigRelease = wanted - state.currentGain > HANG_THRESHOLD_DB;
    if (!isBigRelease || (!memory.isLevelled && memory.hangStartMs === null)) {
      memory.hangStartMs = null;
      return false;
    }
    const now = this.clock.runMs();
    if (memory.hangStartMs === null || now < memory.hangStartMs) memory.hangStartMs = now;
    return now - memory.hangStartMs < HANG_MS;
  }
}
