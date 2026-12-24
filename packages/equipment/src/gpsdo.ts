import type { EquipmentContext } from './context';
import { fnv1a, SeededStream } from './random';
import { replaceState } from './restore';

export interface GpsdoState {
  isPowered: boolean;
  /** Seconds of oven warm-up left. */
  warmupTimeRemaining: number;
  /** Oven temperature, degrees C. */
  temperature: number;
  gnssSignalPresent: boolean;
  isGnssSwitchUp: boolean;
  isGnssAcquiringLock: boolean;
  satelliteCount: number;
  /** Satellites the sky view normally tracks. Defaults to the starting count when that is 4 or more, else 9. */
  nominalSatelliteCount?: number;
  /** UTC accuracy, ns. */
  utcAccuracy: number;
  constellation: 'GPS' | 'GLONASS' | 'BEIDOU' | 'GALILEO' | 'MULTI';
  /** Disciplined to GNSS. False in holdover, where the 10 MHz is still supplied. */
  isLocked: boolean;
  /** Seconds since lock. */
  lockDuration: number;
  /** Frequency accuracy, parts in 10^11. */
  frequencyAccuracy: number;
  /** Allan deviation at 1 s, parts in 10^11. */
  allanDeviation: number;
  /** Phase noise at 10 Hz offset, dBc/Hz. */
  phaseNoise: number;
  isInHoldover: boolean;
  /** Seconds in the current holdover, or in the last one after lock returns. */
  holdoverDuration: number;
  /** Accumulated holdover time error, us. Signed like the frequency error it integrates: positive for a fast 10 MHz. */
  holdoverError: number;
  active10MHzOutputs: number;
  max10MHzOutputs: number;
  /** 10 MHz output level, dBm. */
  output10MHzLevel: number;
  ppsOutputsEnabled: boolean;
  operatingHours: number;
  selfTestPassed: boolean;
  /** Free-running ageing, ppm per year. */
  agingRate: number;
  /** Seconds a warm-up takes from a 10 C oven (default 600). The countdown and the oven heating scale with it. */
  warmupDurationS?: number;
}

interface PendingTimer {
  dueMs: number;
  /** Creation order. Breaks ties between timers due at the same time. */
  seq: number;
}

export interface GpsdoMemory {
  warmupTick: PendingTimer | null;
  stabilityTick: PendingTimer | null;
  holdoverTick: PendingTimer | null;
  /** One per switch-up. A switch-down does not cancel them. */
  gnssAcquisitions: PendingTimer[];
  nextSeq: number;
  nominalSatelliteCount: number;
  satelliteDriftTicks: number;
  /** An outage imposed on the GNSS signal, whatever the switch says. */
  isGnssOutage: boolean;
  /** Only without a supply: where the power switch is. It counts again when the supply returns. */
  heldSwitch?: boolean;
  /** The holdover under way came from a signal outage, so operating hours still count. */
  holdsOperatingHours?: boolean;
}

/** A spoofer walking the receiver's time solution. */
export interface ReferenceDisturbance {
  /** Time error forced on the reference, us. */
  timeOffsetUs: number;
  /** Fractional frequency error forced on the reference. */
  fractionalFrequencyError: number;
}

export interface GpsdoInput {
  disturbance: ReferenceDisturbance | null;
  /** False: the unit gets no power, whatever its switch says. The switch keeps its position. Default true. */
  hasSupply?: boolean;
}

export type GpsdoReferenceCondition = 'locked' | 'holdover' | 'free-run' | 'off';

/** The 10 MHz reference as the rest of the station sees it. */
export interface GpsdoOutput {
  isPresent: boolean;
  isWarmedUp: boolean;
  /** Powered, warm and disciplined. */
  isStable: boolean;
  condition: GpsdoReferenceCondition;
  fractionalFrequencyError: number;
  /** 1PPS time error, us. Signed. */
  timeErrorUs: number;
  /** Frequency accuracy as a fraction. */
  accuracy: number;
  phaseNoise: number;
}

export type GpsdoCondition =
  /** `gpsdo.no-supply`: switched on, and it gets no power. */
  | { code: 'gpsdo.no-supply' | 'gpsdo.not-locked' | 'gpsdo.gnss-lost' | 'gpsdo.self-test-failed' }
  /** `errorUs` is the signed holdover time error. The near-limit condition compares its magnitude. */
  | { code: 'gpsdo.holdover' | 'gpsdo.holdover-near-limit'; errorUs: number }
  | { code: 'gpsdo.oven-temperature'; temperatureC: number };

/** A GPS-disciplined double-oven OCXO. */
const OCXO = {
  /** Fractional frequency error while disciplined (24 h average, plus or minus). */
  lockedAccuracy: 2e-12,
  allanDeviation1s: 1e-11,
  /** Free-running offset once discipline is lost: 1.67 us of time error per hour. */
  holdoverOffset: 1.67e-6 / 3600,
  // Symmetricom 2012 product catalog, p. 19, XLi enhanced low phase noise output 87-8040.
  phaseNoise10Hz: -127,
  lockedUtcAccuracyNs: 30,
} as const;

const WARMUP_TICK_MS = 1000;
const STABILITY_TICK_MS = 5000;
const HOLDOVER_TICK_MS = 1000;
const GNSS_ACQUIRE_MS = 5000;
/** Seconds of warm-up over which the readouts settle. */
const WARMUP_SPEC_S = 600;
/** Stability ticks between satellite-count changes, so at most one a minute. */
const SATELLITE_DRIFT_TICKS = 12;
const DEFAULT_SATELLITE_COUNT = 9;
// The oven set point, ambient and thermal rates are assumed.
const OVEN_TARGET_C = 70;
const AMBIENT_C = 25;
/** Thermal steps per call. One call is one 1/60 s step. */
const HEAT_RATE_PER_STEP = 0.00005;
const COOL_RATE_PER_STEP = 1 - (1 - 0.0001) ** (1 / 60);

/** Fixed per-unit numbers, independent of the session seed. */
const fixedDraw = (key: string): number => new SeededStream(fnv1a(key)).next();

const clampSatellites = (count: number): number => Math.max(4, Math.min(12, count));

/**
 * GPS-disciplined 10 MHz reference. The source of the frequency error every converter locked to it carries.
 * Its timers are due times in memory, run in due order by `update`, so a jump in run time gives the same result as
 * stepping through it.
 */
export class Gpsdo {
  state: GpsdoState;
  private memory: GpsdoMemory;
  private disturbance: ReferenceDisturbance | null = null;
  private readonly unitLockedOffset = (fixedDraw('gpsdo-locked-offset') * 2 - 1) * OCXO.lockedAccuracy;
  private readonly unitHoldoverSign = fixedDraw('gpsdo-holdover-sign') < 0.5 ? -1 : 1;

  static defaultState(): GpsdoState {
    return {
      isPowered: true,
      isLocked: true,
      warmupTimeRemaining: 0,
      temperature: 70,
      gnssSignalPresent: true,
      isGnssSwitchUp: true,
      isGnssAcquiringLock: false,
      satelliteCount: 9,
      utcAccuracy: 0,
      constellation: 'GPS',
      lockDuration: 0,
      frequencyAccuracy: 0,
      allanDeviation: 0,
      phaseNoise: 0,
      isInHoldover: false,
      holdoverDuration: 0,
      holdoverError: 0,
      active10MHzOutputs: 2,
      max10MHzOutputs: 5,
      // dBm. Diarcy Technologies DS-1000/DS-3000 data sheet, p. 1: 0 dBm +/- 1 dB into 50 ohm.
      output10MHzLevel: 0,
      ppsOutputsEnabled: false,
      operatingHours: 6,
      selfTestPassed: true,
      agingRate: 0,
    };
  }

  constructor(
    private readonly ctx: EquipmentContext,
    state: GpsdoState = Gpsdo.defaultState(),
    memory?: GpsdoMemory,
  ) {
    this.state = { ...Gpsdo.defaultState(), ...state };
    this.memory = this.loadMemory(memory);
  }

  /** Puts a snapshot back. The last disturbance stays until the next step. */
  restore(saved: { state: GpsdoState; memory?: GpsdoMemory }): void {
    replaceState(this.state, { ...Gpsdo.defaultState(), ...saved.state });
    this.memory = this.loadMemory(saved.memory);
  }

  /** The saved memory, or else timers started from the settings. */
  private loadMemory(saved?: GpsdoMemory): GpsdoMemory {
    if (saved) {
      const memory = structuredClone(saved);
      this.unlockSavedHoldover(memory);
      return memory;
    }
    const s = this.state;
    const configured = s.nominalSatelliteCount ?? (s.satelliteCount >= 4 ? s.satelliteCount : DEFAULT_SATELLITE_COUNT);
    this.memory = {
      warmupTick: null,
      stabilityTick: null,
      holdoverTick: null,
      gnssAcquisitions: [],
      nextSeq: 1,
      nominalSatelliteCount: clampSatellites(Math.round(configured)),
      satelliteDriftTicks: 0,
      isGnssOutage: false,
    };
    this.unlockSavedHoldover(this.memory);
    if (s.isPowered && s.warmupTimeRemaining === 0 && !s.isLocked) this.startHoldoverTick();
    if (s.isPowered && s.warmupTimeRemaining > 0) this.startWarmupTick();
    if (s.isPowered) this.startStabilityTick();
    return this.memory;
  }

  /** Earlier saves kept the lock through a signal outage: both locked and in holdover. */
  private unlockSavedHoldover(memory: GpsdoMemory): void {
    const { state } = this;
    if (!state.isLocked || !state.isInHoldover) return;
    state.isLocked = false;
    state.lockDuration = 0;
    memory.holdsOperatingHours = true;
  }

  snapshot(): { state: GpsdoState; memory: GpsdoMemory } {
    return { state: { ...this.state }, memory: structuredClone(this.memory) };
  }

  get isGnssOutage(): boolean {
    return this.memory.isGnssOutage;
  }

  get outputs(): GpsdoOutput {
    const { state } = this;
    return {
      isPresent: state.isPowered,
      isWarmedUp: state.warmupTimeRemaining === 0,
      isStable: state.isPowered && state.isLocked && state.warmupTimeRemaining === 0,
      condition: this.referenceCondition(),
      fractionalFrequencyError: this.fractionalFrequencyError(),
      timeErrorUs: this.timeErrorUs(),
      accuracy: state.frequencyAccuracy * 1e-11,
      phaseNoise: state.phaseNoise,
    };
  }

  /**
   * Runs the timers that are due, so that a chain can read the reference for this step before the unit's own
   * `update`, which it places later in signal order.
   */
  beginStep(input: GpsdoInput): void {
    this.setSupply(input.hasSupply ?? true);
    this.disturbance = input.disturbance;
    this.runDueTimers();
  }

  /** After a restore: what the last step was given, without advancing anything. */
  resume(input: GpsdoInput): void {
    this.disturbance = input.disturbance;
  }

  /** One call is one 1/60 s step: the oven temperature moves by a fixed fraction per call. */
  update(input: GpsdoInput): void {
    this.setSupply(input.hasSupply ?? true);
    this.disturbance = input.disturbance;
    this.runDueTimers();
    this.updateLockStatus();
    this.updateSignalQuality();
    this.updateThermalState();
  }

  get hasSupply(): boolean {
    return this.memory.heldSwitch === undefined;
  }

  /** The position of the power switch, also without a supply. */
  get isSwitchedOn(): boolean {
    return this.memory.heldSwitch ?? this.state.isPowered;
  }

  /** A unit that was switched on starts by itself when the supply returns, and warms up from the start. */
  setSupply(hasSupply: boolean): void {
    const { memory } = this;
    if (!hasSupply) {
      memory.heldSwitch ??= this.state.isPowered;
      if (this.state.isPowered) this.switchPower(false);
    } else if (memory.heldSwitch !== undefined) {
      const { heldSwitch } = memory;
      delete memory.heldSwitch;
      this.switchPower(heldSwitch);
    }
  }

  /** The power switch. Without a supply it only changes what happens when the supply returns. */
  setPower(isPowered: boolean): void {
    if (this.memory.heldSwitch === undefined) this.switchPower(isPowered);
    else this.memory.heldSwitch = isPowered;
  }

  private switchPower(isPowered: boolean): void {
    const { state, memory } = this;
    const wasPowered = state.isPowered;
    // Power on again changes nothing: the oven is warm or already warming.
    if (isPowered && wasPowered) return;
    state.isPowered = isPowered;
    if (isPowered) {
      this.resetToWarmup();
      this.startWarmupTick();
      this.startStabilityTick();
      // A receiver that comes up with its switch on starts looking.
      if (state.isGnssSwitchUp) this.startGnssAcquisition();
      return;
    }
    state.isLocked = false;
    state.isInHoldover = false;
    state.holdoverDuration = 0;
    state.gnssSignalPresent = false;
    state.isGnssAcquiringLock = false;
    state.satelliteCount = 0;
    state.lockDuration = 0;
    memory.warmupTick = null;
    memory.stabilityTick = null;
    memory.holdoverTick = null;
    // A receiver without power finds nothing later.
    memory.gnssAcquisitions = [];
  }

  setGnssSwitch(isUp: boolean): void {
    const { state, memory } = this;
    // Up again changes nothing, unless the receiver has no signal and is not looking for one.
    const hasOrSeeks = state.isLocked || state.gnssSignalPresent || state.isGnssAcquiringLock || memory.isGnssOutage;
    if (isUp && state.isGnssSwitchUp && hasOrSeeks) return;
    state.isGnssSwitchUp = isUp;
    state.gnssSignalPresent = false;
    if (!isUp) {
      memory.gnssAcquisitions = [];
      state.isGnssAcquiringLock = false;
      memory.holdsOperatingHours = false;
    }
    if (isUp && state.isPowered) {
      this.startGnssAcquisition();
    } else if (state.isLocked) {
      state.isGnssAcquiringLock = false;
      state.satelliteCount = 0;
      this.enterHoldover();
    }
    this.updateLockStatus();
  }

  /** Drops or restores the GNSS signal itself, with the switch untouched. */
  setGnssSignalPresent(isPresent: boolean): void {
    const { state, memory } = this;
    memory.isGnssOutage = !isPresent;
    if (!isPresent) {
      state.gnssSignalPresent = false;
      state.satelliteCount = 0;
      state.isGnssAcquiringLock = false;
      if (state.isLocked && state.isPowered) {
        memory.holdsOperatingHours = true;
        this.enterHoldover();
      }
      return;
    }
    if (state.isGnssSwitchUp && state.isPowered) this.regainGnss();
  }

  /** Leaves lock for holdover. Only a locked unit can, so a holdover under way is never started again. */
  private enterHoldover(): void {
    const { state } = this;
    state.isLocked = false;
    state.lockDuration = 0;
    state.isInHoldover = true;
    state.holdoverDuration = 0;
    state.holdoverError = 0;
    this.startHoldoverTick();
  }

  referenceCondition(): GpsdoReferenceCondition {
    const { state } = this;
    if (!state.isPowered) return 'off';
    if (state.warmupTimeRemaining > 0) return 'free-run';
    if (state.isInHoldover) return 'holdover';
    return state.isLocked ? 'locked' : 'free-run';
  }

  /** Fractional frequency error of the 10 MHz output. A locked converter carries it on its LO. */
  fractionalFrequencyError(): number {
    switch (this.referenceCondition()) {
      case 'off':
        return 0;
      case 'locked':
        return this.unitLockedOffset + (this.disturbance?.fractionalFrequencyError ?? 0);
      case 'holdover': {
        const agingPerS = (this.state.agingRate * 1e-6) / (365 * 86400);
        return this.unitHoldoverSign * OCXO.holdoverOffset + agingPerS * this.state.holdoverDuration;
      }
      default:
        // While the oven settles the displayed accuracy tracks it.
        return this.unitHoldoverSign * Math.max(OCXO.holdoverOffset, this.state.frequencyAccuracy * 1e-11);
    }
  }

  /** Signed 1PPS time error, us: the holdover walk plus any spoofed offset. */
  timeErrorUs(): number {
    if (!this.state.isPowered) return 0;
    return (this.state.isInHoldover ? this.state.holdoverError : 0) + (this.disturbance?.timeOffsetUs ?? 0);
  }

  conditions(): GpsdoCondition[] {
    const { state } = this;
    if (!this.hasSupply && this.isSwitchedOn) return [{ code: 'gpsdo.no-supply' }];
    if (!state.isPowered) return [];
    const found: GpsdoCondition[] = [];
    if (!state.isLocked && state.warmupTimeRemaining === 0) found.push({ code: 'gpsdo.not-locked' });
    if (!state.gnssSignalPresent) found.push({ code: 'gpsdo.gnss-lost' });
    if (state.isInHoldover) found.push({ code: 'gpsdo.holdover', errorUs: state.holdoverError });
    if (Math.abs(state.holdoverError) > 30) found.push({ code: 'gpsdo.holdover-near-limit', errorUs: state.holdoverError });
    if (state.temperature > 75 || state.temperature < 65) found.push({ code: 'gpsdo.oven-temperature', temperatureC: state.temperature });
    if (!state.selfTestPassed) found.push({ code: 'gpsdo.self-test-failed' });
    return found;
  }

  private startGnssAcquisition(): void {
    this.state.isGnssAcquiringLock = true;
    this.memory.gnssAcquisitions.push(this.newTimer(GNSS_ACQUIRE_MS));
  }

  private newTimer(delayMs: number): PendingTimer {
    return { dueMs: this.ctx.clock.runMs() + delayMs, seq: this.memory.nextSeq++ };
  }

  private startWarmupTick(): void {
    this.memory.warmupTick ??= this.newTimer(WARMUP_TICK_MS);
  }

  private startStabilityTick(): void {
    this.memory.stabilityTick ??= this.newTimer(STABILITY_TICK_MS);
  }

  private startHoldoverTick(): void {
    this.memory.holdoverTick ??= this.newTimer(HOLDOVER_TICK_MS);
  }

  /** Runs every due timer, earliest first, including each repeat that a jump in run time passed. */
  private runDueTimers(): void {
    const now = this.ctx.clock.runMs();
    const { memory } = this;
    const repeating = [
      [memory.warmupTick, WARMUP_TICK_MS],
      [memory.stabilityTick, STABILITY_TICK_MS],
      [memory.holdoverTick, HOLDOVER_TICK_MS],
    ] as const;
    // A host may reset its clock. Start the period again rather than wait for the old time.
    for (const [timer, period] of repeating) if (timer && timer.dueMs - now > period + 1) timer.dueMs = now + period;
    for (const timer of memory.gnssAcquisitions) if (timer.dueMs - now > GNSS_ACQUIRE_MS + 1) timer.dueMs = now + GNSS_ACQUIRE_MS;

    for (;;) {
      let next: PendingTimer | null = null;
      for (const timer of [memory.warmupTick, memory.stabilityTick, memory.holdoverTick, ...memory.gnssAcquisitions]) {
        if (!timer || timer.dueMs > now + 1e-6) continue;
        if (!next || timer.dueMs < next.dueMs || (timer.dueMs === next.dueMs && timer.seq < next.seq)) next = timer;
      }
      if (!next) return;
      if (next === memory.warmupTick) {
        next.dueMs += WARMUP_TICK_MS;
        this.warmupTick();
      } else if (next === memory.stabilityTick) {
        next.dueMs += STABILITY_TICK_MS;
        this.stabilityTick();
      } else if (next === memory.holdoverTick) {
        next.dueMs += HOLDOVER_TICK_MS;
        this.holdoverTick();
      } else {
        memory.gnssAcquisitions.splice(memory.gnssAcquisitions.indexOf(next), 1);
        this.finishGnssAcquisition();
      }
    }
  }

  private warmupTick(): void {
    const { state } = this;
    if (!state.isPowered) {
      this.memory.warmupTick = null;
      return;
    }
    if (state.warmupTimeRemaining > 0) {
      const durationS = this.warmupDurationS;
      // A duration set part way through a warm-up, or on a saved one, also bounds what is left of it.
      if (state.warmupDurationS !== undefined) state.warmupTimeRemaining = Math.min(state.warmupTimeRemaining, durationS);
      state.warmupTimeRemaining -= 1;
      const heating = durationS === WARMUP_SPEC_S ? 0.02 : 1 - 0.98 ** (WARMUP_SPEC_S / durationS);
      state.temperature += (OVEN_TARGET_C - state.temperature) * heating;
      const progress = 1 - state.warmupTimeRemaining / durationS;
      state.frequencyAccuracy = 1000 * ((OCXO.holdoverOffset * 1e11) / 1000) ** progress;
      state.allanDeviation = 100 * ((OCXO.allanDeviation1s * 1e11) / 100) ** progress;
      state.phaseNoise = -80 + (OCXO.phaseNoise10Hz + 80) * progress;
    } else if (!state.isLocked && state.gnssSignalPresent) {
      this.achieveLock();
    }
  }

  private stabilityTick(): void {
    const { state, memory } = this;
    if (!state.isPowered) return;
    // The hours also run through a holdover that a signal outage started, until the switch goes down.
    if (!state.isLocked && !(state.isInHoldover && memory.holdsOperatingHours)) return;
    if (state.isLocked) state.lockDuration += 5;
    state.operatingHours += 5 / 3600;
    if (state.gnssSignalPresent && state.satelliteCount < 4) {
      this.reacquireSatellites();
    } else if (state.gnssSignalPresent) {
      memory.satelliteDriftTicks++;
      if (memory.satelliteDriftTicks >= SATELLITE_DRIFT_TICKS) {
        memory.satelliteDriftTicks = 0;
        const offset = Math.floor(this.ctx.random('gpsdo').next() * 3) - 1;
        state.satelliteCount = clampSatellites(memory.nominalSatelliteCount + offset);
      }
    }
  }

  private holdoverTick(): void {
    const { state } = this;
    if (!state.isInHoldover || !state.isPowered) {
      this.memory.holdoverTick = null;
      return;
    }
    state.holdoverDuration += 1;
    // Time error is the integral of the signed frequency error: dx/dt = y.
    state.holdoverError += this.fractionalFrequencyError() * 1e6;
  }

  private finishGnssAcquisition(): void {
    this.state.isGnssAcquiringLock = false;
    // In an outage there is no signal to find. Holdover continues.
    if (this.memory.isGnssOutage) {
      this.state.satelliteCount = 0;
      return;
    }
    this.regainGnss();
  }

  private regainGnss(): void {
    this.state.gnssSignalPresent = true;
    this.reacquireSatellites();
    this.state.isInHoldover = false;
    this.state.holdoverError = 0;
    this.updateLockStatus();
  }

  /** The same sky comes back, so the nominal count. */
  private reacquireSatellites(): void {
    this.state.satelliteCount = this.memory.nominalSatelliteCount;
    this.memory.satelliteDriftTicks = 0;
  }

  private updateLockStatus(): void {
    const { state } = this;
    if (state.isPowered && state.isGnssSwitchUp && state.warmupTimeRemaining === 0) {
      if (!state.isLocked && state.gnssSignalPresent) this.achieveLock();
    } else {
      state.isLocked = false;
      state.lockDuration = 0;
    }
  }

  private achieveLock(): void {
    const { state } = this;
    state.isLocked = true;
    state.lockDuration = 0;
    state.frequencyAccuracy = Math.abs(this.unitLockedOffset) * 1e11;
    state.allanDeviation = OCXO.allanDeviation1s * 1e11;
    state.phaseNoise = OCXO.phaseNoise10Hz;
  }

  private updateSignalQuality(): void {
    const { state } = this;
    const condition = this.referenceCondition();
    if (condition === 'off') {
      state.phaseNoise = 0;
      state.frequencyAccuracy = 999;
      state.allanDeviation = 99;
      state.utcAccuracy = 0;
      return;
    }
    // The warm-up tick owns the readouts while the oven settles.
    if (state.warmupTimeRemaining > 0) return;
    state.frequencyAccuracy = Math.abs(this.fractionalFrequencyError()) * 1e11;
    state.allanDeviation = OCXO.allanDeviation1s * 1e11;
    state.phaseNoise = OCXO.phaseNoise10Hz;
    state.utcAccuracy = condition === 'locked' && state.gnssSignalPresent ? OCXO.lockedUtcAccuracyNs + Math.abs(this.timeErrorUs()) * 1000 : 0;
  }

  private updateThermalState(): void {
    const { state } = this;
    const [target, rate] = state.isPowered ? [OVEN_TARGET_C, HEAT_RATE_PER_STEP] : [AMBIENT_C, COOL_RATE_PER_STEP];
    state.temperature += (target - state.temperature) * rate;
  }

  private get warmupDurationS(): number {
    return this.state.warmupDurationS ?? WARMUP_SPEC_S;
  }

  private resetToWarmup(): void {
    const { state } = this;
    const atSpecS = (OVEN_TARGET_C - state.temperature) / 0.1;
    state.warmupTimeRemaining = Math.ceil((atSpecS * this.warmupDurationS) / WARMUP_SPEC_S);
    state.isLocked = false;
    state.lockDuration = 0;
    state.allanDeviation = 99;
    state.phaseNoise = -80;
    state.isInHoldover = false;
    state.holdoverDuration = 0;
    state.holdoverError = 0;
    state.satelliteCount = 0;
  }
}
