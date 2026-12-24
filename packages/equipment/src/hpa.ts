import { im3ProductsDbm, outputBackoffFromP1dbDb } from 'rftk';
import { type AmplifierModel, amplifierFromDatasheet, carrierToIm3Db, inputForOutputDbm, outputPowerDbm } from './amplifier-models';
import type { EquipmentContext } from './context';
import { dbToLinearPower, linearPowerToDb } from './db';
import {
  clearTripCounters,
  countTripReading,
  type HpaLimiterMemory,
  type HpaTrip,
  type HpaTripMemory,
  limitedBackOffDb,
  totalPowerDbm,
  tripCauses,
} from './hpa-protection';
import { followHeater, type HpaWarmupMemory, type HpaWarmupOptions, initialWarmup, warmupRemainingMs } from './hpa-warmup';
import { replaceState } from './restore';
import { SignalOrigin } from './signal-origin';
import type { dB, dBm, Hertz, RfCarrier, RfFrequency } from './units';

export interface HpaState {
  /** Composite output minus input, dB. */
  gain: dB;
  noiseFloor: number;
  isPowered: boolean;
  /** Operator back-off, dB. With ALC it is the output back-off held. Without, it sets a fixed gain. */
  backOff: number;
  /** Composite output, dBm (-90 when not transmitting). */
  outputPower: dBm;
  /** Output back-off under 3 dB with RF on. */
  isOverdriven: boolean;
  /** Two-tone third-order intermodulation at this drive, dBc. */
  imdLevel: number;
  /** Case temperature, degrees C. */
  temperature: number;
  isHpaEnabled: boolean;
  isHpaSwitchEnabled: boolean;
  /** Saturated output, dBm. Sets the knee of an SSPA. */
  maxOutputPower?: dBm;
  /** Output at 1 dB compression, dBm (default 59, assumed). */
  p1db?: dBm;
  /** 'twta' (Saleh, default) or 'sspa' (Rapp). */
  amplifierType?: 'twta' | 'sspa';
  /** Gain with the attenuator at 0 dB (default 60). */
  smallSignalGain?: dB;
  /** Attenuator range, dB (default 40). */
  attenuatorRangeDb?: number;
  /** Automatic level control (default true). */
  isAlcEnabled?: boolean;
  /** Drive the fixed gain is calibrated on, dBm (default 0). */
  ratedInputDbm?: dBm;
  attenuationDb?: number;
  /** Composite input, dBm (-90 with no drive). */
  inputPower?: dBm;
  /** Output back-off from P1dB, dB (null with no RF). */
  outputBackoffDb?: number | null;
  /** The ALC is at an end stop. */
  isAlcAtLimit?: boolean;
  /** Case rise over ambient at saturation, degrees C (default 45). */
  thermalRiseAtSatC?: number;
  ambientTemperatureC?: number;
}

export interface HpaMemory {
  lastThermalRunMs: number | null;
  /** False until the first update: a running unit starts at its thermal equilibrium. */
  isThermalPrimed: boolean;
  /** Drive the cached two-tone result was computed at, dBm. */
  twoToneInputDbm: number | null;
  /** Cached two-tone C/IM3, dB. Null means no products (infinite). */
  carrierToIm3Db: number | null;
  /** Only without a supply: where the power switch is. It counts again when the supply returns. */
  heldSwitch?: boolean;
  /** Each of these is present only when its option is set. */
  limiter?: HpaLimiterMemory;
  trip?: HpaTripMemory;
  warmup?: HpaWarmupMemory;
}

/** Protection the station fits. Settings, not state: not saved, and a restore keeps them. */
export interface HpaOptions {
  /** Level control holds the total output at or under this, dBm. */
  limitDbm?: number;
  /** A total output over this trips the amplifier, dBm. */
  tripDbm?: number;
  /** A trip with the composite input over this names input overdrive, dBm. */
  inputLimitDbm?: number;
  warmup?: HpaWarmupOptions;
}

export type HpaEvent =
  | { code: 'hpa.limiting'; limitDbm: number }
  | ({ code: 'hpa.high-power-trip' } & HpaTrip)
  | { code: 'hpa.enabled-after-warmup' };

export type HpaOperatingState = 'off' | 'warming' | 'standby' | 'transmit';
export type HpaResetBlockReason = 'unpowered' | 'above-trip-level';
export type HpaNotReadyReason = 'unpowered' | 'tripped' | 'warming' | 'output-off';

export interface HpaInput {
  /** The BUC output, before the cable to the HPA. */
  carriers: readonly RfCarrier[];
  cableLossDb: number;
  isBucPowered: boolean;
  isBucMuted: boolean;
  /** A BUC in loopback sends the HPA nothing. */
  isBucLoopback: boolean;
  /** False: the unit gets no power, whatever its switch says. The switch keeps its position. Default true. */
  hasSupply?: boolean;
}

export type HpaCondition =
  | { code: 'hpa.overdrive'; imdDbc: number | null }
  /** `hpa.no-supply`: switched on, and it gets no power. */
  | { code: 'hpa.no-supply' | 'hpa.alc-at-max-gain' | 'hpa.alc-at-min-gain' | 'hpa.no-buc-power' }
  | { code: 'hpa.over-temperature'; temperatureC: number }
  | { code: 'hpa.amplifying-noise'; isBucMuted: boolean; isBucOff: boolean }
  | { code: 'hpa.output-limited'; limitDbm: number }
  | ({ code: 'hpa.high-power-trip' } & HpaTrip);

/** An operator action worth logging, or the reason a request was refused. */
export type HpaAction =
  | { code: 'hpa.power-on' | 'hpa.power-off' | 'hpa.enable-blocked-unpowered' | 'hpa.enable-blocked-tripped' }
  | { code: 'hpa.enable-requested' | 'hpa.enable-request-withdrawn' | 'hpa.trip-reset' }
  | { code: 'hpa.trip-reset-refused'; reason: HpaResetBlockReason }
  | { code: 'hpa.back-off-set'; backOffDb: number; previousBackOffDb: number };

const MIN_BACK_OFF_DB = 0;
const MAX_BACK_OFF_DB = 30;
const THERMAL_TAU_S = 120;
/** DC-to-RF efficiency at saturation. */
const EFFICIENCY_AT_SAT = { twta: 0.5, sspa: 0.3 } as const;
/** Idle draw as a fraction of the DC input at saturation. Assumed. */
const IDLE_FRACTION = 0.05;
const NO_OUTPUT_DBM = -90 as dBm;
const NO_IMD_DBC = -80;
/** Product pairs grow as the square of the carrier count. */
const MAX_IM_CARRIERS = 4;

function initialMemory(): HpaMemory {
  return { lastThermalRunMs: null, isThermalPrimed: false, twoToneInputDbm: null, carrierToIm3Db: null };
}

/**
 * High power amplifier: a memoryless curve behind an input attenuator. The composite drive goes through the curve and
 * every carrier gets the composite gain. Intermodulation products and regrowth shoulders are reported apart from the
 * carriers, for display. They are not part of the radiated output.
 */
export class Hpa {
  state: HpaState;
  outputs: RfCarrier[] = [];
  /** IM3 products or regrowth shoulders at the output. */
  distortion: RfCarrier[] = [];
  private memory: HpaMemory = initialMemory();
  private input: HpaInput | null = null;
  private cachedModel: AmplifierModel | null = null;
  private modelKey = '';

  static defaultState(): HpaState {
    return {
      isPowered: true,
      backOff: 10,
      outputPower: NO_OUTPUT_DBM,
      isOverdriven: false,
      imdLevel: NO_IMD_DBC,
      temperature: 25,
      isHpaEnabled: false,
      isHpaSwitchEnabled: false,
      noiseFloor: -140,
      gain: 0 as dB,
      isAlcEnabled: true,
    };
  }

  constructor(
    private readonly ctx: EquipmentContext,
    state: HpaState = Hpa.defaultState(),
    memory?: HpaMemory,
    private readonly options: HpaOptions = {},
  ) {
    this.state = { ...Hpa.defaultState(), ...state };
    this.memory = this.adoptMemory(memory);
  }

  snapshot(): { state: HpaState; memory: HpaMemory } {
    return { state: { ...this.state }, memory: structuredClone(this.memory) };
  }

  /** Puts a snapshot back. The last outputs and input stay until the next step. */
  restore(saved: { state: HpaState; memory?: HpaMemory }): void {
    replaceState(this.state, { ...Hpa.defaultState(), ...saved.state });
    this.memory = this.adoptMemory(saved.memory);
  }

  /** The saved memory, with what the options need and nothing they do not. Reads `state`. */
  private adoptMemory(saved: HpaMemory = initialMemory()): HpaMemory {
    const { limiter, trip, warmup, ...memory }: HpaMemory = structuredClone(saved);
    const { options } = this;
    const found: HpaMemory = memory;
    if (options.limitDbm !== undefined) found.limiter = limiter ?? { isFailed: false, isReported: false };
    if (options.tripDbm !== undefined) found.trip = trip ?? { latched: null, overMs: 0, readings: 0, lastRunMs: null };
    if (options.warmup) found.warmup = warmup ?? initialWarmup(options.warmup, this.state.isPowered, this.ctx.clock.runMs());
    return found;
  }

  get operatingState(): HpaOperatingState {
    if (!this.state.isPowered) return 'off';
    if (this.isWarming) return 'warming';
    return this.state.isHpaEnabled && !this.trip ? 'transmit' : 'standby';
  }

  /** 0 when warm. With power off, what it would need if power came back now. */
  get warmupRemainingMs(): number {
    const { warmup } = this.memory;
    return warmup ? warmupRemainingMs(warmup, this.options.warmup!, this.ctx.clock.runMs()) : 0;
  }

  get isEnableRequested(): boolean {
    return this.memory.warmup?.isEnableRequested ?? false;
  }

  get isLimiting(): boolean {
    const { state } = this;
    return this.limitedBackOff !== null && state.isPowered && state.isHpaEnabled && !state.isAlcAtLimit && this.outputs.length > 0;
  }

  get trip(): HpaTrip | null {
    const latched = this.memory.trip?.latched;
    return latched ? structuredClone(latched) : null;
  }

  get resetBlockReason(): HpaResetBlockReason | null {
    if (!this.state.isPowered) return 'unpowered';
    const { tripDbm } = this.options;
    return tripDbm !== undefined && this.state.isHpaEnabled && totalPowerDbm(this.outputs) > tripDbm ? 'above-trip-level' : null;
  }

  get notReadyReason(): HpaNotReadyReason | null {
    if (!this.state.isPowered) return 'unpowered';
    if (this.trip) return 'tripped';
    if (this.isWarming) return 'warming';
    return this.state.isHpaEnabled ? null : 'output-off';
  }

  /** Clears a latched trip. The output stays off. Null: nothing is latched. */
  resetTrip(): HpaAction | null {
    const { trip } = this.memory;
    if (!trip?.latched) return null;
    const reason = this.resetBlockReason;
    if (reason) return { code: 'hpa.trip-reset-refused', reason };
    trip.latched = null;
    clearTripCounters(trip);
    this.switchOutput(false);
    this.reprocess();
    return { code: 'hpa.trip-reset' };
  }

  /** Drops a remembered enable, also while the power is off. The output itself stays as it is. */
  withdrawEnableRequest(): HpaAction | null {
    const { warmup } = this.memory;
    if (!warmup?.isEnableRequested) return null;
    warmup.isEnableRequested = false;
    return { code: 'hpa.enable-request-withdrawn' };
  }

  /** Fault: level control ignores the output limit. */
  setLimiterFailed(isFailed: boolean): void {
    if (!this.memory.limiter) return;
    this.memory.limiter.isFailed = isFailed;
    this.reprocess();
  }

  private get isWarming(): boolean {
    return this.state.isPowered && this.warmupRemainingMs > 0;
  }

  /** The back-off the limit imposes, or null while the operator's applies. */
  private get limitedBackOff(): number | null {
    const { limitDbm } = this.options;
    if (limitDbm === undefined || !this.isAlcEnabled || this.memory.limiter?.isFailed) return null;
    return limitedBackOffDb(limitDbm, this.p1db, this.state.backOff);
  }

  /** The back-off level control holds. */
  private get effectiveBackOff(): number {
    return this.limitedBackOff ?? this.state.backOff;
  }

  private switchOutput(isOn: boolean): void {
    this.state.isHpaSwitchEnabled = isOn;
    this.state.isHpaEnabled = isOn;
  }

  private followHeater(): void {
    const { warmup } = this.memory;
    if (warmup) followHeater(warmup, this.options.warmup!, this.state.isPowered, this.ctx.clock.runMs());
  }

  /** While warming the output is off, and an enabled one is kept as a request. */
  private holdForWarmup(): boolean {
    const { warmup } = this.memory;
    if (!warmup || !this.isWarming || !this.state.isHpaEnabled) return false;
    this.switchOutput(false);
    warmup.isEnableRequested = !this.trip;
    return true;
  }

  private updateWarmup(events: HpaEvent[]): void {
    this.followHeater();
    this.holdForWarmup();
    const { warmup } = this.memory;
    if (!warmup?.isEnableRequested || !this.state.isPowered || this.isWarming) return;
    warmup.isEnableRequested = false;
    if (this.trip) return;
    this.switchOutput(true);
    events.push({ code: 'hpa.enabled-after-warmup' });
  }

  private holdForTrip(): void {
    if (!this.memory.trip?.latched) return;
    this.switchOutput(false);
    if (this.memory.warmup) this.memory.warmup.isEnableRequested = false;
  }

  private updateTrip(events: HpaEvent[]): void {
    const { trip } = this.memory;
    const { tripDbm, inputLimitDbm } = this.options;
    if (!trip || tripDbm === undefined) return;
    const now = this.ctx.clock.runMs();
    const elapsed = trip.lastRunMs === null ? 0 : Math.max(0, now - trip.lastRunMs);
    trip.lastRunMs = now;
    if (trip.latched) return;
    const levelDbm = totalPowerDbm(this.outputs);
    if (!countTripReading(trip, levelDbm, tripDbm, elapsed)) return;
    const causes = tripCauses({
      isAlcEnabled: this.isAlcEnabled,
      isAlcAtLimit: this.state.isAlcAtLimit === true,
      inputDbm: this.state.inputPower ?? NO_OUTPUT_DBM,
      inputLimitDbm,
    });
    trip.latched = { levelDbm: levelDbm as dBm, causes };
    clearTripCounters(trip);
    this.holdForTrip();
    this.reprocess();
    events.push({ code: 'hpa.high-power-trip', ...structuredClone(trip.latched) });
  }

  /** A limiting episode ends when the demand is back under the limit, or power or output is off. */
  private endLimitingEpisode(): void {
    const { limiter } = this.memory;
    if (limiter && !(this.limitedBackOff !== null && this.state.isPowered && this.state.isHpaEnabled)) limiter.isReported = false;
  }

  private reportLimiting(events: HpaEvent[]): void {
    this.endLimitingEpisode();
    const { limiter } = this.memory;
    if (!limiter || limiter.isReported || !this.isLimiting) return;
    limiter.isReported = true;
    events.push({ code: 'hpa.limiting', limitDbm: this.options.limitDbm! });
  }

  get model(): AmplifierModel {
    const kind = this.state.amplifierType === 'sspa' ? 'rapp' : 'saleh';
    const key = `${kind}|${this.smallSignalGainDb}|${this.p1db}|${this.state.maxOutputPower}`;
    if (key !== this.modelKey || !this.cachedModel) {
      this.modelKey = key;
      this.cachedModel = amplifierFromDatasheet(kind, this.smallSignalGainDb, this.p1db, this.state.maxOutputPower);
    }
    return this.cachedModel;
  }

  get p1db(): dBm {
    return (this.state.p1db ?? 59) as dBm;
  }

  get psatDbm(): dBm {
    return this.model.psatDbm as dBm;
  }

  private get smallSignalGainDb(): number {
    return this.state.smallSignalGain ?? 60;
  }

  private get attenuatorRangeDb(): number {
    return this.state.attenuatorRangeDb ?? 40;
  }

  private get isAlcEnabled(): boolean {
    return this.state.isAlcEnabled !== false;
  }

  /** After a restore: what the last step was given, without processing it. */
  resume(input: HpaInput): void {
    this.input = input;
  }

  update(input: HpaInput): HpaEvent[] {
    const events: HpaEvent[] = [];
    this.input = input;
    this.setSupply(input.hasSupply ?? true);
    // Power sequencing: no HPA without a powered BUC.
    if (this.state.isPowered && !input.isBucPowered) this.state.isPowered = false;
    this.updateWarmup(events);
    this.holdForTrip();
    this.process(input);
    this.updateTemperature();
    this.updateTrip(events);
    this.reportLimiting(events);
    return events;
  }

  get hasSupply(): boolean {
    return this.memory.heldSwitch === undefined;
  }

  /** The position of the power switch, also without a supply. */
  get isSwitchedOn(): boolean {
    return this.memory.heldSwitch ?? this.state.isPowered;
  }

  /** When the supply returns, the unit goes on as its switches say, after a new warm-up where it has one. */
  setSupply(hasSupply: boolean): void {
    const { state, memory } = this;
    if (!hasSupply) {
      memory.heldSwitch ??= state.isPowered;
      state.isPowered = false;
    } else if (memory.heldSwitch !== undefined) {
      state.isPowered = memory.heldSwitch;
      delete memory.heldSwitch;
    }
    this.followHeater();
  }

  /**
   * Refused (stays off) while the BUC is unpowered. Without a supply of its own the switch only changes what happens when
   * the supply returns.
   */
  setPower(isOn: boolean): HpaAction | null {
    const { memory } = this;
    if (memory.heldSwitch !== undefined) {
      if (memory.heldSwitch === isOn) return null;
      memory.heldSwitch = isOn;
      return { code: isOn ? 'hpa.power-on' : 'hpa.power-off' };
    }
    const wasPowered = this.state.isPowered;
    this.state.isPowered = this.input?.isBucPowered === false ? false : isOn;
    if (this.state.isPowered === wasPowered) return null;
    this.followHeater();
    if (this.holdForWarmup()) this.reprocess();
    this.endLimitingEpisode();
    return { code: this.state.isPowered ? 'hpa.power-on' : 'hpa.power-off' };
  }

  setBackOff(backOffDb: number): HpaAction | null {
    const previous = this.state.backOff;
    this.state.backOff = Math.max(MIN_BACK_OFF_DB, Math.min(MAX_BACK_OFF_DB, backOffDb));
    this.reprocess();
    return this.state.backOff === previous ? null : { code: 'hpa.back-off-set', backOffDb: this.state.backOff, previousBackOffDb: previous };
  }

  setAlcEnabled(isEnabled: boolean): void {
    this.state.isAlcEnabled = isEnabled;
    this.reprocess();
  }

  /** Flips the RF output enable. The switch flag follows what the amplifier does. */
  toggleOutput(): HpaAction | null {
    if (!this.state.isPowered) return { code: 'hpa.enable-blocked-unpowered' };
    if (this.trip) return { code: 'hpa.enable-blocked-tripped' };
    const { warmup } = this.memory;
    if (warmup) {
      // A request stands until the update that carries it out, so a second press still withdraws it.
      if (this.isWarming || warmup.isEnableRequested) {
        warmup.isEnableRequested = !warmup.isEnableRequested;
        return { code: warmup.isEnableRequested ? 'hpa.enable-requested' : 'hpa.enable-request-withdrawn' };
      }
    }
    this.switchOutput(!this.state.isHpaEnabled);
    this.reprocess();
    return null;
  }

  /** Where the case temperature is heading, degrees C. */
  equilibriumTemperatureC(): number {
    const ambient = this.state.ambientTemperatureC ?? 25;
    if (!this.state.isPowered) return ambient;
    const efficiency = EFFICIENCY_AT_SAT[this.state.amplifierType === 'sspa' ? 'sspa' : 'twta'];
    const psatW = dbToLinearPower(this.psatDbm - 30);
    const dcAtSatW = psatW / efficiency;
    const idleW = IDLE_FRACTION * dcAtSatW;
    // Sized so full saturated output runs thermalRiseAtSatC over ambient.
    const thermalResistance = (this.state.thermalRiseAtSatC ?? 45) / (idleW + dcAtSatW - psatW);
    const outW = this.outputs.length > 0 ? dbToLinearPower(this.state.outputPower - 30) : 0;
    const dcW = idleW + dcAtSatW * Math.sqrt(Math.min(1, outW / psatW));
    return ambient + thermalResistance * Math.max(0, dcW - outW);
  }

  conditions(): HpaCondition[] {
    const { state, input } = this;
    const found: HpaCondition[] = [];
    if (!this.hasSupply && this.isSwitchedOn) found.push({ code: 'hpa.no-supply' });
    if (state.isOverdriven && state.isPowered) {
      const imd = state.imdLevel;
      found.push({ code: 'hpa.overdrive', imdDbc: Number.isFinite(imd) && imd > NO_IMD_DBC ? imd : null });
    }
    if (state.isPowered && state.isHpaEnabled && this.isAlcEnabled && state.isAlcAtLimit && this.outputs.length > 0) {
      const isShort = (state.outputBackoffDb ?? 0) > this.effectiveBackOff;
      found.push({ code: isShort ? 'hpa.alc-at-max-gain' : 'hpa.alc-at-min-gain' });
    }
    if (this.isLimiting) found.push({ code: 'hpa.output-limited', limitDbm: this.options.limitDbm! });
    const { trip } = this;
    if (trip) found.push({ code: 'hpa.high-power-trip', ...trip });
    if (state.temperature > 85) found.push({ code: 'hpa.over-temperature', temperatureC: state.temperature });
    if (!input) return found;
    if (state.isPowered && !input.isBucPowered) found.push({ code: 'hpa.no-buc-power' });
    // An enabled HPA behind a muted or dead BUC amplifies noise.
    if (state.isHpaEnabled && (input.isBucMuted || !input.isBucPowered)) {
      found.push({ code: 'hpa.amplifying-noise', isBucMuted: input.isBucMuted, isBucOff: !input.isBucPowered });
    }
    return found;
  }

  private reprocess(): void {
    if (this.input) this.process(this.input);
    this.endLimitingEpisode();
  }

  /** Attenuation that puts the composite output at P1dB minus back-off, before the range clamp. */
  private setpointAttenuationDb(compositeInDbm: number): number {
    const neededIn = inputForOutputDbm(this.model, this.p1db - this.effectiveBackOff);
    return neededIn === null ? 0 : compositeInDbm - neededIn;
  }

  /** ALC off: the rated drive comes out at P1dB minus back-off on the linear gain. */
  private fixedGainAttenuationDb(): number {
    const wanted = (this.state.ratedInputDbm ?? 0) + this.smallSignalGainDb - (this.p1db - this.state.backOff);
    return Math.max(0, Math.min(this.attenuatorRangeDb, wanted));
  }

  private process(input: HpaInput): void {
    const { state, memory } = this;
    const source = input.isBucLoopback ? [] : input.carriers;
    const inputs = input.cableLossDb === 0 ? source : source.map((c) => ({ ...c, power: (c.power - input.cableLossDb) as dBm }));
    const inMw = inputs.reduce((sum, sig) => sum + dbToLinearPower(sig.power), 0);
    const compositeIn = inMw > 0 ? linearPowerToDb(inMw) : Number.NEGATIVE_INFINITY;
    state.inputPower = (Number.isFinite(compositeIn) ? compositeIn : NO_OUTPUT_DBM) as dBm;

    const range = this.attenuatorRangeDb;
    if (Number.isFinite(compositeIn)) {
      if (this.isAlcEnabled) {
        const wanted = this.setpointAttenuationDb(compositeIn);
        state.attenuationDb = Math.max(0, Math.min(range, wanted));
        state.isAlcAtLimit = wanted < -0.05 || wanted > range + 0.05;
      } else {
        state.attenuationDb = this.fixedGainAttenuationDb();
        state.isAlcAtLimit = false;
      }
    } else if (!this.isAlcEnabled) {
      state.attenuationDb = this.fixedGainAttenuationDb();
    }
    const attenuation = state.attenuationDb ?? 0;

    if (!(state.isPowered && state.isHpaEnabled && !this.isWarming && !this.trip && inputs.length > 0)) {
      this.outputs = [];
      this.distortion = [];
      state.outputPower = NO_OUTPUT_DBM;
      state.outputBackoffDb = null;
      state.isOverdriven = false;
      state.imdLevel = NO_IMD_DBC;
      // What the amplifier would apply to a small signal now.
      state.gain = (state.isPowered ? this.smallSignalGainDb - attenuation : 0) as dB;
      return;
    }

    const model = this.model;
    const driveDbm = compositeIn - attenuation;
    const compositeOut = outputPowerDbm(model, driveDbm);
    const compositeGain = compositeOut - compositeIn;

    this.outputs = inputs.map((sig) => ({
      ...sig,
      power: (sig.power + compositeGain) as dBm,
      origin: SignalOrigin.HIGH_POWER_AMPLIFIER,
    }));

    state.outputPower = compositeOut as dBm;
    state.gain = compositeGain as dB;
    state.outputBackoffDb = outputBackoffFromP1dbDb(model, driveDbm);
    state.isOverdriven = state.outputBackoffDb < 3;

    // The two-tone integral is costly, so it is redone only when the drive moves.
    if (memory.twoToneInputDbm === null || !(Math.abs(driveDbm - memory.twoToneInputDbm) < 0.005)) {
      memory.twoToneInputDbm = Number.isFinite(driveDbm) ? driveDbm : null;
      const computed = carrierToIm3Db(model, driveDbm);
      memory.carrierToIm3Db = Number.isFinite(computed) ? computed : null;
    }
    const cToIm3 = memory.carrierToIm3Db ?? Number.POSITIVE_INFINITY;
    state.imdLevel = Number.isFinite(cToIm3) ? Math.max(NO_IMD_DBC, -cToIm3) : NO_IMD_DBC;

    this.distortion = this.distortionProducts(this.outputs, compositeOut, cToIm3);
  }

  /**
   * Several carriers: the 2fi - fj products, scaled from the equal two-tone result at the same composite power.
   * One carrier: regrowth shoulders at f +/- B, each at the two-tone C/IM3 below it.
   */
  private distortionProducts(carriers: RfCarrier[], compositeOutDbm: number, cToIm3Db: number): RfCarrier[] {
    if (!Number.isFinite(cToIm3Db) || carriers.length === 0) return [];
    const make = (base: RfCarrier, id: string, frequency: number, bandwidth: number, power: number): RfCarrier => ({
      ...base,
      signalId: `${base.signalId}:${id}`,
      frequency: frequency as RfFrequency,
      bandwidth: bandwidth as Hertz,
      power: power as dBm,
      modulation: 'null',
      fec: 'null',
      isDistortion: true,
      origin: SignalOrigin.HIGH_POWER_AMPLIFIER,
    });

    if (carriers.length === 1) {
      const c = carriers[0];
      const shoulder = c.power - cToIm3Db;
      return [
        make(c, 'regrowth-lo', c.frequency - c.bandwidth, c.bandwidth, shoulder),
        make(c, 'regrowth-hi', c.frequency + c.bandwidth, c.bandwidth, shoulder),
      ];
    }

    const used = [...carriers].sort((a, b) => b.power - a.power).slice(0, MAX_IM_CARRIERS);
    const perToneEq = compositeOutDbm + linearPowerToDb(0.5);
    // rftk needs finite inputs. A carrier at -Infinity dBm keeps the plain arithmetic.
    if (used.every((c) => Number.isFinite(c.frequency) && Number.isFinite(c.power) && c.bandwidth >= 0)) {
      return im3ProductsDbm({
        carriers: used.map((c) => ({ frequencyHz: c.frequency, bandwidthHz: c.bandwidth, powerDbm: c.power })),
        perToneEquivalentDbm: perToneEq,
        carrierToIm3Db: cToIm3Db,
      }).map((p) => make(used[p.i], `im3-${used[p.j].signalId}`, p.frequencyHz, p.bandwidthHz, p.powerDbm));
    }
    const imEq = perToneEq - cToIm3Db;
    return used.flatMap((ci) =>
      used
        .filter((cj) => cj !== ci)
        .map((cj) => {
          const power = imEq + 2 * (ci.power - perToneEq) + (cj.power - perToneEq);
          return make(ci, `im3-${cj.signalId}`, 2 * ci.frequency - cj.frequency, 2 * ci.bandwidth + cj.bandwidth, power);
        }),
    );
  }

  private updateTemperature(): void {
    const { memory, state } = this;
    const now = this.ctx.clock.runMs();
    const last = memory.lastThermalRunMs;
    memory.lastThermalRunMs = now;
    const dtS = last !== null && now >= last ? (now - last) / 1000 : 0;
    const target = this.equilibriumTemperatureC();
    if (!memory.isThermalPrimed) {
      memory.isThermalPrimed = true;
      state.temperature = target;
      return;
    }
    if (dtS > 0) state.temperature += (target - state.temperature) * (1 - Math.exp(-dtS / THERMAL_TAU_S));
  }
}
