import { mixerSidebandFrequencyHz } from 'rftk';
import { type AmplifierModel, amplifierFromDatasheet, outputPowerDbm } from './amplifier-models';
import type { EquipmentContext } from './context';
import { dbToLinearPower, linearPowerToDb } from './db';
import { FreeRunDrift, LO_PHASE_NOISE_DBC_HZ, loErrorHz } from './lo-reference';
import { ReferenceLock } from './reference-lock';
import { replaceState } from './restore';
import { SignalOrigin } from './signal-origin';
import { type ThermalSample, ThermalTrendLog } from './thermal-trend';
import type { dB, dBm, Hertz, IfCarrier, MHz, RfCarrier, RfFrequency } from './units';

export interface SpuriousOutput {
  frequency: Hertz;
  /** Level relative to the carrier, dBc. */
  level: number;
  /** Orders in N x LO +/- M x IF. */
  loHarmonic: number;
  ifHarmonic: number;
}

export interface BucState {
  isPowered: boolean;
  isMuted: boolean;
  isLoopback: boolean;
  /** Case temperature, degrees C. */
  temperature: number;
  /** Supply current, A. */
  currentDraw: number;
  loFrequency: MHz;
  isExtRefLocked: boolean;
  /** LO error, Hz. */
  frequencyError: number;
  /** Phase lock tracking range, Hz. */
  phaseLockRange: number;
  filterLowHz: Hertz;
  filterHighHz: Hertz;
  filterRejectionDb: dB;
  gain: dB;
  outputPower: dBm;
  /** P1dB of the output stage, dBm. */
  saturationPower: dBm;
  gainFlatness: dB;
  /** Group delay, ns. */
  groupDelay: number;
  phaseNoise: number;
  spuriousOutputs: SpuriousOutput[];
  /** dBm/Hz. */
  noiseFloor: number;
  /** Supply voltage, V (default 24). */
  supplyVoltageV?: number;
  /** Current with no RF out, A (default 2.6). */
  idleCurrentA?: number;
  /** Extra output-stage current at saturation, A (default 2.4). */
  amplifierCurrentAtSatA?: number;
  /** Heatsink thermal resistance, C/W (default 0.30, assumed). */
  thermalResistanceCPerW?: number;
  /** Cooling air, degrees C (default 25). */
  ambientTemperatureC?: number;
  /** Composite IF drive, dBm (-120 with none). */
  inputPower?: dBm;
  /** Gain compression at the present drive, dB. */
  compression?: number;
}

export interface BucMemory {
  lastThermalRunMs: number | null;
  /** False until the first update: a running unit starts at its thermal equilibrium. */
  isThermalPrimed: boolean;
  /** A staged excess current snaps the draw to its equilibrium on the next update. */
  isCurrentPrimeDue: boolean;
  isLogBackfillDue: boolean;
  /** Staged cooling fault: degrees C above the normal target. */
  thermalOffsetC: number;
  /** Staged cooling fault: thermal resistance multiplier. */
  coolingFactor: number;
  /** Staged fault: extra supply current, A. */
  excessCurrentA: number;
  /** Only without a supply: where the power switch is. It counts again when the supply returns. */
  heldSwitch?: boolean;
  referenceLock: { lockDueMs: number | null };
  drift: { isRunning: boolean; ppm: number };
  temperatureLog: ThermalSample[];
}

export interface BucInput {
  /** IF carriers from the transmitters that are on the air, before the IF cable. */
  carriers: readonly IfCarrier[];
  /** IF cable loss from modem to BUC, dB. */
  cableLossDb: number;
  /** The station 10 MHz reference. */
  reference: { isPresent: boolean; isWarmedUp: boolean; fractionalFrequencyError: number };
  /** False: the unit gets no power, whatever its switch says. The switch keeps its position. Default true. */
  hasSupply?: boolean;
}

export type BucCondition =
  /** `buc.no-supply`: switched on, and it gets no power. */
  | { code: 'buc.no-supply' | 'buc.acquiring-reference' | 'buc.not-locked' | 'buc.loopback' }
  | { code: 'buc.frequency-error'; errorHz: number }
  | { code: 'buc.near-saturation'; outputPowerDbm: number }
  | { code: 'buc.over-temperature'; temperatureC: number }
  | { code: 'buc.cooling-fault'; thermalOffsetC: number; coolingFactor: number }
  | { code: 'buc.high-current'; currentA: number }
  | { code: 'buc.phase-noise-degraded'; phaseNoiseDbcHz: number };

/** An operator action worth logging. */
export type BucAction = { code: 'buc.gain-set'; gainDb: number; previousGainDb: number };

/** Outdoor-unit heatsink time constant, s. Assumed. */
const THERMAL_TAU_S = 600;
/** Bias and fan control settling, s. Assumed. */
const CURRENT_TAU_S = 2;
const MUTED_GAIN_DB = -170;
/** Reported power when nothing comes out, dBm. */
const OUTPUT_FLOOR_DBM = -120 as dBm;
const DRIFT_PPM_PER_SQRT_HOUR = 2;
const DRIFT_INITIAL_PPM = 10;
const DRIFT_LIMIT_PPM = 30;


/** Block upconverter: IF to RF, soft compression, LO error, heat and supply current. */
export class Buc {
  state: BucState;
  outputs: RfCarrier[] = [];
  /** Case temperature trend log. */
  readonly temperatureLog = new ThermalTrendLog();
  private memory: Omit<BucMemory, 'referenceLock' | 'drift' | 'temperatureLog'>;
  private readonly referenceLock: ReferenceLock;
  private readonly drift: FreeRunDrift;
  private inputs: readonly IfCarrier[] = [];
  private isReferencePresent = false;
  private cachedModel: AmplifierModel | null = null;
  private modelKey = '';

  static defaultState(): BucState {
    return {
      isPowered: true,
      isMuted: false,
      isLoopback: false,
      temperature: 25,
      currentDraw: 0,
      loFrequency: 6425 as MHz,
      isExtRefLocked: true,
      frequencyError: 0,
      // The lock range, filter rejection, compression point and noise floor here are assumed.
      phaseLockRange: 10000,
      filterLowHz: 5.925e9 as Hertz,
      filterHighHz: 6.425e9 as Hertz,
      filterRejectionDb: -60 as dB,
      gain: 0 as dB,
      outputPower: -10 as dBm,
      saturationPower: 15 as dBm,
      // Assumed. Raditek SATCOM brochure 2013, p. 34, states for a full-band L to C converter +/-1 dB typical over the
      // band and +/-0.5 dB maximum over any 40 MHz.
      gainFlatness: 0.5 as dB,
      groupDelay: 3,
      phaseNoise: -100,
      spuriousOutputs: [],
      noiseFloor: -140,
    };
  }

  constructor(
    private readonly ctx: EquipmentContext,
    state: BucState = Buc.defaultState(),
    memory?: BucMemory,
  ) {
    this.state = { ...Buc.defaultState(), ...state };
    this.referenceLock = new ReferenceLock(ctx);
    this.drift = new FreeRunDrift(() => ctx.random('buc'), DRIFT_PPM_PER_SQRT_HOUR, DRIFT_INITIAL_PPM, DRIFT_LIMIT_PPM);
    this.memory = this.loadMemory(memory);
  }

  /** Puts a snapshot back. The last outputs and input stay until the next step. */
  restore(saved: { state: BucState; memory?: BucMemory }): void {
    replaceState(this.state, { ...Buc.defaultState(), ...saved.state });
    this.memory = this.loadMemory(saved.memory);
  }

  private loadMemory(saved?: BucMemory): Omit<BucMemory, 'referenceLock' | 'drift' | 'temperatureLog'> {
    const { referenceLock, drift, temperatureLog, ...own } = saved ?? {
      lastThermalRunMs: null,
      isThermalPrimed: false,
      isCurrentPrimeDue: false,
      isLogBackfillDue: true,
      thermalOffsetC: 0,
      coolingFactor: 1,
      excessCurrentA: 0,
      referenceLock: { lockDueMs: null },
      drift: { isRunning: false, ppm: 0 },
      temperatureLog: [],
    };
    this.referenceLock.restore(referenceLock);
    this.drift.restore(drift);
    const samples = this.temperatureLog.samples as ThermalSample[];
    samples.splice(0, samples.length, ...temperatureLog.map((s) => ({ ...s })));
    return own;
  }

  snapshot(): { state: BucState; memory: BucMemory } {
    return structuredClone({
      state: this.state,
      memory: {
        ...this.memory,
        referenceLock: this.referenceLock.snapshot(),
        drift: this.drift.snapshot(),
        temperatureLog: [...this.temperatureLog.samples],
      },
    });
  }

  get isAcquiringReference(): boolean {
    return this.referenceLock.isAcquiring && !this.state.isExtRefLocked && this.state.isPowered && this.isReferencePresent;
  }

  /** A reference pull-in was under way at the last update. Not in the memory: pass it back to `resume`. */
  get isPullingIn(): boolean {
    return this.referenceLock.isAcquiring;
  }

  /** After a restore: what the last step was given, without processing it. */
  resume(input: BucInput, isPullingIn: boolean): void {
    this.inputs =
      input.cableLossDb === 0 ? input.carriers : input.carriers.map((c) => ({ ...c, power: (c.power - input.cableLossDb) as dBm }));
    this.isReferencePresent = input.reference.isPresent;
    this.referenceLock.resume(isPullingIn);
  }

  update(input: BucInput): void {
    const { state } = this;
    this.setSupply(input.hasSupply ?? true);
    this.inputs =
      input.cableLossDb === 0 ? input.carriers : input.carriers.map((c) => ({ ...c, power: (c.power - input.cableLossDb) as dBm }));
    this.isReferencePresent = input.reference.isPresent;
    const dtS = this.advanceRunClock();

    state.isExtRefLocked = this.referenceLock.update({
      isPowered: state.isPowered,
      isReferencePresent: input.reference.isPresent,
      isLocked: state.isExtRefLocked,
    });
    const isOnReference = state.isExtRefLocked && input.reference.isWarmedUp;
    this.updateFrequencyError(dtS, isOnReference, input.reference.fractionalFrequencyError);
    this.updateSignalQuality(isOnReference);

    if (!state.isPowered) {
      this.outputs = [];
      state.inputPower = OUTPUT_FLOOR_DBM;
      state.compression = 0;
      this.updateOutputPower();
      this.updateThermalState(dtS);
      return;
    }

    // Every carrier in the output filter gets the composite gain at the composite drive.
    const inBand = this.inputs
      .map((sig) => ({ sig, rfHz: this.rfFrequency(sig.frequency, isOnReference) }))
      .filter(({ rfHz }) => this.isInPassband(rfHz));
    const inMw = inBand.reduce((sum, { sig }) => sum + dbToLinearPower(sig.power), 0);
    const compositeIn = inMw > 0 ? linearPowerToDb(inMw) : Number.NEGATIVE_INFINITY;
    state.inputPower = (Number.isFinite(compositeIn) ? compositeIn : OUTPUT_FLOOR_DBM) as dBm;

    let gain: number = state.isMuted ? MUTED_GAIN_DB : state.gain;
    state.compression = 0;
    if (!state.isMuted && Number.isFinite(compositeIn)) {
      const compressed = outputPowerDbm(this.model, compositeIn) - compositeIn;
      state.compression = state.gain - compressed;
      gain = compressed;
    }
    const phaseNoise = isOnReference ? LO_PHASE_NOISE_DBC_HZ.locked : LO_PHASE_NOISE_DBC_HZ.bucUnlocked;

    this.outputs = inBand.map(({ sig, rfHz }) => ({
      ...sig,
      frequency: rfHz,
      // High-side injection (LO - IF) mirrors the spectrum.
      ...(rfHz < this.state.loFrequency * 1e6 && { isSpectrumInverted: !sig.isSpectrumInverted }),
      power: (sig.power + gain) as dBm,
      phaseNoiseDbcHz: phaseNoise,
      origin: SignalOrigin.BUC,
    }));

    this.updateOutputPower();
    this.updateThermalState(dtS);
  }

  get hasSupply(): boolean {
    return this.memory.heldSwitch === undefined;
  }

  /** The position of the power switch, also without a supply. */
  get isSwitchedOn(): boolean {
    return this.memory.heldSwitch ?? this.state.isPowered;
  }

  /** The power switch. Without a supply it only changes what happens when the supply returns. */
  setPower(isOn: boolean): void {
    if (this.memory.heldSwitch === undefined) this.state.isPowered = isOn;
    else this.memory.heldSwitch = isOn;
  }

  setSupply(hasSupply: boolean): void {
    const { state, memory } = this;
    if (!hasSupply) {
      memory.heldSwitch ??= state.isPowered;
      state.isPowered = false;
    } else if (memory.heldSwitch !== undefined) {
      state.isPowered = memory.heldSwitch;
      delete memory.heldSwitch;
    }
  }

  setGain(gainDb: number): BucAction | null {
    const previous = this.state.gain;
    this.state.gain = gainDb as dB;
    return previous === gainDb ? null : { code: 'buc.gain-set', gainDb, previousGainDb: previous };
  }

  /** Stages a cooling fault that adds a fixed rise, whatever the drive. */
  setThermalOffset(deltaC: number): void {
    this.memory.thermalOffsetC = Math.max(0, deltaC);
  }

  /** Stages degraded cooling: every watt dissipated lifts the case by this factor more. */
  setCoolingFactor(factor: number): void {
    this.memory.coolingFactor = Math.max(1, factor);
  }

  /** Stages extra supply current from a failing output stage, A. Muting removes it. */
  setExcessCurrent(amps: number): void {
    this.memory.excessCurrentA = Math.max(0, amps);
    this.memory.isCurrentPrimeDue = this.memory.excessCurrentA > 0;
  }

  /** Sets the case temperature now. It then follows its equilibrium. */
  setTemperature(celsius: number): void {
    this.memory.isThermalPrimed = true;
    this.state.temperature = celsius;
    this.memory.isLogBackfillDue = true;
  }

  /** The output stage's AM/AM curve: Rapp with P1dB at `saturationPower`. */
  get model(): AmplifierModel {
    const key = `${this.state.gain}|${this.state.saturationPower}`;
    if (key !== this.modelKey || !this.cachedModel) {
      this.modelKey = key;
      this.cachedModel = amplifierFromDatasheet('rapp', this.state.gain, this.state.saturationPower);
    }
    return this.cachedModel;
  }

  hasRfOutput(): boolean {
    return this.state.isPowered && !this.state.isMuted && this.outputs.length > 0;
  }

  /** Which sideband of the first IF carrier is in the output filter. */
  injectionMode(): 'low' | 'high' | 'none' | 'no-input' {
    if (this.inputs.length === 0) return 'no-input';
    const loHz = this.state.loFrequency * 1e6;
    if (this.isInPassband(loHz + this.inputs[0].frequency)) return 'low';
    return this.isInPassband(loHz - this.inputs[0].frequency) ? 'high' : 'none';
  }

  /** Supply current at the present operating point, A. */
  equilibriumCurrentA(): number {
    const { state } = this;
    if (!state.isPowered) return 0;
    const idle = state.idleCurrentA ?? 2.6;
    const ampAtSat = state.amplifierCurrentAtSatA ?? 2.4;
    const psatMw = dbToLinearPower(this.model.psatDbm);
    const outMw = this.hasRfOutput() ? dbToLinearPower(state.outputPower) : 0;
    // Class AB: output-stage current follows the output amplitude.
    return idle + ampAtSat * Math.sqrt(Math.min(1, outMw / psatMw)) + (state.isMuted ? 0 : this.memory.excessCurrentA);
  }

  private get ambientC(): number {
    return this.state.ambientTemperatureC ?? 25;
  }

  /** Where the case temperature is heading, degrees C. */
  equilibriumTemperatureC(): number {
    const { state } = this;
    const ambient = this.ambientC;
    if (!state.isPowered) return ambient;
    const dcW = (state.supplyVoltageV ?? 24) * this.equilibriumCurrentA();
    const rfOutW = this.hasRfOutput() ? dbToLinearPower(state.outputPower - 30) : 0;
    const resistance = (state.thermalResistanceCPerW ?? 0.3) * this.memory.coolingFactor;
    return ambient + resistance * Math.max(0, dcW - rfOutW) + this.memory.thermalOffsetC;
  }

  conditions(): BucCondition[] {
    const { state, memory } = this;
    if (!this.hasSupply && this.isSwitchedOn) return [{ code: 'buc.no-supply' }];
    if (!state.isPowered) return [];
    const isAcquiring = this.isAcquiringReference;
    const isUnlocked = !state.isExtRefLocked && !isAcquiring;
    const found: BucCondition[] = [];
    if (isAcquiring) found.push({ code: 'buc.acquiring-reference' });
    if (isUnlocked && this.isReferencePresent) found.push({ code: 'buc.not-locked' });
    if (isUnlocked && Math.abs(state.frequencyError) > 50000) found.push({ code: 'buc.frequency-error', errorHz: state.frequencyError });
    if (this.outputs.length > 0 && state.outputPower > state.saturationPower - 2) {
      found.push({ code: 'buc.near-saturation', outputPowerDbm: state.outputPower });
    }
    if (state.temperature > 70) found.push({ code: 'buc.over-temperature', temperatureC: state.temperature });
    if (memory.thermalOffsetC > 0 || memory.coolingFactor > 1) {
      found.push({ code: 'buc.cooling-fault', thermalOffsetC: memory.thermalOffsetC, coolingFactor: memory.coolingFactor });
    }
    if (state.currentDraw > 4.5) found.push({ code: 'buc.high-current', currentA: state.currentDraw });
    if (isUnlocked && state.phaseNoise > -85) found.push({ code: 'buc.phase-noise-degraded', phaseNoiseDbcHz: state.phaseNoise });
    if (state.isLoopback) found.push({ code: 'buc.loopback' });
    return found;
  }

  private advanceRunClock(): number {
    const now = this.ctx.clock.runMs();
    const last = this.memory.lastThermalRunMs;
    this.memory.lastThermalRunMs = now;
    return last !== null && now >= last ? (now - last) / 1000 : 0;
  }

  /** The mixer makes LO+IF and LO-IF. The output filter picks. */
  private rfFrequency(ifHz: number, isOnReference: boolean): RfFrequency {
    const loHz = this.state.loFrequency * 1e6 + (isOnReference ? 0 : this.state.frequencyError);
    const mixes = loHz > 0 && ifHz > 0;
    // rftk rejects a sideband at or below 0 Hz and an IF of 0. Neither is ever in band.
    const upper = mixes ? mixerSidebandFrequencyHz({ ifHz, loHz, sideband: 'upper' }) : loHz + ifHz;
    const lower = mixes && loHz > ifHz ? mixerSidebandFrequencyHz({ ifHz, loHz, sideband: 'lower' }) : loHz - ifHz;
    if (this.isInPassband(upper)) return upper as RfFrequency;
    return (this.isInPassband(lower) ? lower : upper) as RfFrequency;
  }

  private isInPassband(hz: number): boolean {
    return hz >= this.state.filterLowHz && hz <= this.state.filterHighHz;
  }

  /**
   * On the station reference the LO carries its fractional error. Otherwise it runs on its own oscillator, a seeded
   * random walk on run time.
   */
  private updateFrequencyError(dtS: number, isOnReference: boolean, referenceError: number): void {
    const loHz = this.state.loFrequency * 1e6;
    if (isOnReference) {
      this.drift.stop();
      this.state.frequencyError = loErrorHz(loHz, referenceError);
      return;
    }
    this.drift.start();
    this.drift.step(dtS);
    this.state.frequencyError = loErrorHz(loHz, this.drift.ppm / 1e6);
  }

  private updateSignalQuality(isOnReference: boolean): void {
    const { state } = this;
    if (!state.isPowered) {
      state.phaseNoise = 0;
      state.groupDelay = 0;
      state.spuriousOutputs = [];
      return;
    }
    state.phaseNoise = isOnReference ? LO_PHASE_NOISE_DBC_HZ.locked : LO_PHASE_NOISE_DBC_HZ.bucUnlocked;
    // Group delay and spur levels are assumed.
    state.groupDelay = 3 + (state.temperature - 25) * 0.1;
    const loHz = state.loFrequency * 1e6;
    state.spuriousOutputs = this.inputs.flatMap(({ frequency }) => [
      { frequency: (2 * loHz - frequency) as Hertz, level: -35, loHarmonic: 2, ifHarmonic: -1 },
      { frequency: (2 * loHz + frequency) as Hertz, level: -40, loHarmonic: 2, ifHarmonic: 1 },
      { frequency: (3 * loHz - frequency) as Hertz, level: -47, loHarmonic: 3, ifHarmonic: -1 },
    ]);
  }

  private updateOutputPower(): void {
    const mw = this.outputs.reduce((sum, sig) => sum + dbToLinearPower(sig.power), 0);
    this.state.outputPower = Math.max(OUTPUT_FLOOR_DBM, mw > 0 ? linearPowerToDb(mw) : -Infinity) as dBm;
  }

  private updateThermalState(dtS: number): void {
    const { state, memory } = this;
    if (!memory.isThermalPrimed) {
      memory.isThermalPrimed = true;
      state.temperature = this.equilibriumTemperatureC();
      state.currentDraw = this.equilibriumCurrentA();
      memory.isCurrentPrimeDue = false;
      return;
    }
    if (memory.isCurrentPrimeDue) {
      memory.isCurrentPrimeDue = false;
      state.currentDraw = this.equilibriumCurrentA();
    }
    if (!(dtS > 0)) return;
    state.temperature += (this.equilibriumTemperatureC() - state.temperature) * (1 - Math.exp(-dtS / THERMAL_TAU_S));
    state.currentDraw += (this.equilibriumCurrentA() - state.currentDraw) * (1 - Math.exp(-dtS / CURRENT_TAU_S));
    if (!state.isPowered) state.currentDraw = 0;
    this.recordTemperature();
  }

  /** The first log, and the one after a staged temperature, writes its past along the heating curve. */
  private recordTemperature(): void {
    const now = this.ctx.clock.runMs();
    if (this.memory.isLogBackfillDue) {
      this.memory.isLogBackfillDue = false;
      this.temperatureLog.backfill(now, this.state.temperature, this.equilibriumTemperatureC(), THERMAL_TAU_S, this.ambientC);
      return;
    }
    this.temperatureLog.record(now, this.state.temperature);
  }
}
