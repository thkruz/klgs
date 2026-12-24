/**
 * Antenna pedestal and control unit: power, tracking modes, servo motion, travel limits, wind de-pointing and the
 * program track with its step-track overlay.
 *
 * The predicted direction of the target and the beacon C/N are inputs. The pedestal is never told where the target
 * really is. Antenna gain and pattern are not here: the host passes the beamwidth and the pattern loss.
 */
import { angularSeparationDeg } from 'rftk';
import type { EquipmentContext } from './context';
import { replaceState } from './restore';
import { BEACON_LOCK_CN_DB, StepTrack, type StepTrackMemory, type StepTrackState } from './step-track';

/** Time from power-on until the control unit is operational, ms. Assumed. */
export const PEDESTAL_POWER_UP_MS = 3000;
/** Time auto track takes to declare lock, ms */
export const AUTO_TRACK_ACQUIRE_MS = 3000;
/** Program track reads locked while the pattern loss at the servo error is under this, dB */
export const PROGRAM_TRACK_LOCK_LOSS_DB = 1;
export const STOW_ELEVATION_DEG = 90;
export const MAINTENANCE_ELEVATION_DEG = 5;
export const DEFAULT_MAX_RATE_DEG_S = 3;
const DEFAULT_AZ_RANGE_DEG: [number, number] = [-180, 540];
const DEFAULT_EL_RANGE_DEG: [number, number] = [0, 90];
/** Pointing within this of the commanded position is there, degrees */
const ON_TARGET_DEG = 0.01;
/** Outside program track any commanded change above float noise is a command, degrees */
const COMMAND_STEP_EPSILON_DEG = 1e-6;
/** A UTC step this much longer than the run time step is a clock jump, ms */
const SKIP_DETECT_MS = 250;
/** Longest run time step the servo integrates, ms */
const MAX_FRAME_MS = 5000;
const DEFAULT_FRAME_MS = 1000 / 60;
const HIGH_POLARIZATION_DEG = 45;

export interface PedestalConfig {
  /** Elevation travel [min, max], degrees. Default 0 to 90. A track waits at the end of it. */
  elRangeDeg?: [number, number];
  azContinuous?: boolean;
  /**
   * Azimuth travel [min, max], degrees, when not continuous. Default -180 to 540. A track that reaches the end of it
   * goes back a turn, or stops there and raises a fault when no turn is in range.
   */
  azRangeDeg?: [number, number];
  /** Slew rate limit per axis, deg/s. */
  maxRateDegS?: number;
  /** Acceleration limit per axis, deg/s². Default: the rate limit reached in 1 s. */
  maxAccelDegS2?: number;
  /** De-pointing `deg` in a wind of `atMps`. The load goes with the square of the wind speed. */
  windDePointing?: { deg: number; atMps: number };
  /** De-pointing per m/s of wind, degrees: a straight line for a small range of speeds. It adds to `windDePointing`. */
  windDePointingDegPerMps?: number;
  /** RMS pointing jitter of the servo, degrees. */
  pointingSigmaDeg?: number;
  /** A linear feed follows the target's polarization skew in program track. Default 'linear'. */
  polType?: 'linear' | 'circular';
}

export type TrackingMode = 'stow' | 'maintenance' | 'manual' | 'program-track';
export type PedestalLock = 'locked' | 'unlocked' | 'unknown';
export type TargetId = string | number;

export interface Direction {
  azDeg: number;
  elDeg: number;
}

export interface PredictedDirection extends Direction {
  /** Linear polarization skew of the target's downlink at this station, degrees. */
  polarizationSkewDeg?: number;
  /** The turn a track takes: the azimuth nearest to this, for a turn planned ahead. Default: nearest to the dish. */
  nearAzDeg?: number;
}

export interface TravelFault {
  code: 'pedestal.azimuth-limit' | 'pedestal.elevation-limit';
  valueDeg: number;
  minDeg: number;
  maxDeg: number;
}

export type PedestalCondition =
  | TravelFault
  | { code: 'pedestal.not-operational' }
  | { code: 'pedestal.acu-fault' }
  | { code: 'pedestal.acquiring' }
  | { code: 'pedestal.auto-track-failed' }
  | { code: 'pedestal.high-polarization'; polarizationDeg: number }
  | { code: 'pedestal.manual' };

export interface PedestalState {
  isPowered: boolean;
  /** The plant supplies the unit. Set by the last step's input. */
  hasSupply: boolean;
  isOperational: boolean;
  /** Program track, step track and lock logic are dead. Manual, stow and maintenance moves still work. */
  isAcuFaulted: boolean;
  /** Actual pointing. Azimuth is not wrapped, degrees. */
  azimuthDeg: number;
  elevationDeg: number;
  polarizationDeg: number;
  targetAzimuthDeg: number;
  targetElevationDeg: number;
  targetPolarizationDeg: number;
  isSlewing: boolean;
  trackingMode: TrackingMode;
  /** The program-track target, as the host names it. */
  targetId: TargetId | null;
  isLocked: boolean;
  isBeaconLocked: boolean;
  isAutoTrackSwitchUp: boolean;
  isAutoTrackEnabled: boolean;
  /** Commands waiting for `apply()`. */
  stagedAzimuthDeg: number | null;
  stagedElevationDeg: number | null;
  stagedPolarizationDeg: number | null;
  stagedTrackingMode: TrackingMode | null;
  fault: TravelFault | null;
  windSpeedMps: number;
}

export interface PedestalMemory {
  lastRunMs: number | null;
  lastUtcMs: number | null;
  /** Time a clock jump gave the servo and it has not finished spending, ms. */
  skipBudgetMs: number;
  skipFramesLeft: number;
  azRateDegS: number;
  elRateDegS: number;
  lastTargetAzDeg: number | null;
  lastTargetElDeg: number | null;
  lastOffsetAzDeg: number | null;
  lastOffsetElDeg: number | null;
  arrivalPending: boolean;
  /** A commanded move arrived since the last step began. */
  hasArrived: boolean;
  /** Put the pedestal on the program-track target on the next step, for a session saved locked. */
  snapPending: boolean;
  powerUpDueMs: number | null;
  lockDueMs: number | null;
}

export interface PedestalInput {
  /** False when the plant does not supply the unit. Default true. */
  hasSupply?: boolean;
  isAcuFaulted?: boolean;
  /** Wind over the site, m/s. */
  windSpeedMps?: number;
  /** Where the ephemeris says the program-track target is. Null when there is none. */
  prediction: PredictedDirection | null;
  /** Beacon C/N of this step in the tracking bandwidth, dB. Null without a beacon; absent without a beacon receiver. */
  beaconCnDb?: number | null;
  /** -3 dB beamwidth at the tracking frequency, degrees. */
  beamwidthDeg: number;
  /** Gain lost at an off-axis angle at the tracking frequency, dB. */
  patternLossDb(offAxisDeg: number): number;
  /** Length of this step for the servo, ms. Default: the run time since the last step. */
  frameMs?: number;
  /** A commanded move arrived. Called inside the step, where `hasArrived` is set. */
  onArrival?(): void;
  /** Program track gained or lost lock. Called inside the step. */
  onTrackLockChange?(): void;
}

export interface PedestalHost {
  /**
   * The state object to work on, for a host that keeps the state in its own format (accessors are fine). The loaded
   * state is written into it.
   */
  state?: PedestalState;
  /** The same for the step track's state. The host's values are kept; a loaded step-track state is not written into it. */
  stepTrackState?: StepTrackState;
}

export interface PedestalOutput {
  /** Actual pointing with the step-track offsets in it. */
  azimuthDeg: number;
  /** The same, wrapped to 0 to 360. */
  normalizedAzimuthDeg: number;
  elevationDeg: number;
  polarizationDeg: number;
  /** Beam de-pointing from wind, degrees. Its direction is random: combine it in quadrature. */
  windDePointingDeg: number;
  pointingSigmaDeg: number;
  isSlewing: boolean;
  isLocked: boolean;
  isBeaconLocked: boolean;
  /** Off its operating point on purpose: stowed, or moving to a new position. */
  isRepositioning: boolean;
  lock: PedestalLock;
  /** A commanded move arrived in this step. */
  hasArrived: boolean;
}

export interface PedestalSnapshot {
  state: PedestalState;
  memory: PedestalMemory;
  stepTrack: { state: StepTrackState; memory?: StepTrackMemory };
}

export interface PedestalSaved {
  state?: Partial<PedestalState>;
  memory?: PedestalMemory;
  stepTrack?: { state?: Partial<StepTrackState>; memory?: StepTrackMemory };
}

export class Pedestal {
  readonly state: PedestalState;
  readonly stepTrack: StepTrack;
  private memory: PedestalMemory;

  static defaultState(): PedestalState {
    return {
      isPowered: true,
      hasSupply: true,
      isOperational: true,
      isAcuFaulted: false,
      azimuthDeg: 0,
      elevationDeg: 0,
      polarizationDeg: 0,
      targetAzimuthDeg: 0,
      targetElevationDeg: 0,
      targetPolarizationDeg: 0,
      isSlewing: false,
      trackingMode: 'manual',
      targetId: null,
      isLocked: false,
      isBeaconLocked: false,
      isAutoTrackSwitchUp: false,
      isAutoTrackEnabled: false,
      stagedAzimuthDeg: null,
      stagedElevationDeg: null,
      stagedPolarizationDeg: null,
      stagedTrackingMode: null,
      fault: null,
      windSpeedMps: 0,
    };
  }

  constructor(
    private readonly ctx: EquipmentContext,
    private readonly config: PedestalConfig = {},
    saved: PedestalSaved = {},
    host: PedestalHost = {},
  ) {
    const loaded = Pedestal.loadState(saved);
    this.state = host.state ? Object.assign(host.state, loaded) : loaded;
    this.memory = this.loadMemory(saved);
    this.stepTrack = new StepTrack(ctx, saved.stepTrack?.state, saved.stepTrack?.memory, host.stepTrackState);
  }

  restore(saved: PedestalSaved): void {
    replaceState(this.state, Pedestal.loadState(saved));
    this.memory = this.loadMemory(saved);
    this.stepTrack.restore({ state: saved.stepTrack?.state ?? {}, memory: saved.stepTrack?.memory });
  }

  snapshot(): PedestalSnapshot {
    const stepTrack = this.stepTrack.snapshot();
    return structuredClone({ state: { ...this.state }, memory: this.memory, stepTrack: { ...stepTrack, state: { ...stepTrack.state } } });
  }

  /** A save without memory holds still where it is unless it names targets outside manual mode. */
  private static loadState(saved: PedestalSaved): PedestalState {
    const state = { ...Pedestal.defaultState(), ...structuredClone(saved.state ?? {}) };
    if (saved.memory) return state;
    const given = state.trackingMode === 'manual' ? {} : (saved.state ?? {});
    if (given.targetAzimuthDeg === undefined) state.targetAzimuthDeg = state.azimuthDeg;
    if (given.targetElevationDeg === undefined) state.targetElevationDeg = state.elevationDeg;
    if (given.targetPolarizationDeg === undefined) state.targetPolarizationDeg = state.polarizationDeg;
    return state;
  }

  private loadMemory(saved: PedestalSaved): PedestalMemory {
    if (saved.memory) return structuredClone(saved.memory);
    const state = saved.state ?? {};
    return {
      lastRunMs: null,
      lastUtcMs: null,
      skipBudgetMs: 0,
      skipFramesLeft: 0,
      azRateDegS: 0,
      elRateDegS: 0,
      lastTargetAzDeg: null,
      lastTargetElDeg: null,
      lastOffsetAzDeg: null,
      lastOffsetElDeg: null,
      arrivalPending: false,
      hasArrived: false,
      snapPending: state.trackingMode === 'program-track' && state.isBeaconLocked === true && (state.targetId ?? null) !== null,
      powerUpDueMs: null,
      lockDueMs: null,
    };
  }

  get isLivePowered(): boolean {
    return this.state.isPowered && this.state.hasSupply;
  }

  private get canCommand(): boolean {
    return this.isLivePowered && this.state.isOperational;
  }

  get normalizedAzimuthDeg(): number {
    return normalizeAzimuth(this.state.azimuthDeg);
  }

  get windDePointingDeg(): number {
    const { windDePointing: square, windDePointingDegPerMps = 0 } = this.config;
    const speed = this.state.windSpeedMps;
    return windDePointingDegPerMps * speed + (square ? square.deg * (speed / square.atMps) ** 2 : 0);
  }

  get isRepositioning(): boolean {
    const { trackingMode, isSlewing, isLocked } = this.state;
    if (trackingMode === 'stow') return true;
    return isSlewing && !(trackingMode === 'program-track' && isLocked);
  }

  get lock(): PedestalLock {
    const { isAcuFaulted, isLocked, isBeaconLocked } = this.state;
    if (isAcuFaulted) return 'unknown';
    if (this.isRepositioning) return 'unlocked';
    return isLocked || isBeaconLocked ? 'locked' : 'unlocked';
  }

  get outputs(): PedestalOutput {
    const s = this.state;
    return {
      azimuthDeg: s.azimuthDeg,
      normalizedAzimuthDeg: this.normalizedAzimuthDeg,
      elevationDeg: s.elevationDeg,
      polarizationDeg: s.polarizationDeg,
      windDePointingDeg: this.windDePointingDeg,
      pointingSigmaDeg: this.config.pointingSigmaDeg ?? 0,
      isSlewing: s.isSlewing,
      isLocked: s.isLocked,
      isBeaconLocked: s.isBeaconLocked,
      isRepositioning: this.isRepositioning,
      lock: this.lock,
      hasArrived: this.memory.hasArrived,
    };
  }

  /** Great-circle angle from where the pedestal points to a direction, degrees. */
  separationDeg(to: Direction): number {
    const az1 = this.normalizedAzimuthDeg;
    const el1 = this.state.elevationDeg;
    const { azDeg, elDeg } = to;
    // rftk throws outside its domain (non-finite azimuth, elevation past 90 deg). The plain law of cosines does not.
    if (Number.isFinite(az1) && Number.isFinite(azDeg) && Math.abs(el1) <= 90 && Math.abs(elDeg) <= 90) {
      return angularSeparationDeg({ azimuth1Deg: az1, elevation1Deg: el1, azimuth2Deg: azDeg, elevation2Deg: elDeg });
    }
    const d2r = Math.PI / 180;
    const cosSep =
      Math.sin(el1 * d2r) * Math.sin(elDeg * d2r) + Math.cos(el1 * d2r) * Math.cos(elDeg * d2r) * Math.cos((azDeg - az1) * d2r);
    return Math.acos(Math.max(-1, Math.min(1, cosSep))) / d2r;
  }

  /** The off-axis angle the antenna pattern sees toward a direction: separation, wind and jitter in quadrature. */
  offAxisDeg(to: Direction): number {
    return Math.hypot(this.separationDeg(to), this.windDePointingDeg, this.config.pointingSigmaDeg ?? 0);
  }

  /**
   * Finishes the power-up and lock delays that are due. `update` does this itself; a host with its own timers calls it
   * when one fires, so the state does not wait for the next step.
   */
  runDueTimers(): { poweredUp: boolean; locked: boolean } {
    const m = this.memory;
    const now = this.ctx.clock.runMs();
    const fired = { poweredUp: false, locked: false };
    // A host may reset its clock. Start the delay again rather than wait for the old time.
    const due = (at: number, delay: number) => (at - now > delay + 1 ? now + delay : at);
    if (m.powerUpDueMs !== null) {
      m.powerUpDueMs = due(m.powerUpDueMs, PEDESTAL_POWER_UP_MS);
      if (m.powerUpDueMs <= now + 1e-6) {
        m.powerUpDueMs = null;
        this.state.isOperational = true;
        fired.poweredUp = true;
      }
    }
    if (m.lockDueMs !== null) {
      m.lockDueMs = due(m.lockDueMs, AUTO_TRACK_ACQUIRE_MS);
      if (m.lockDueMs <= now + 1e-6) {
        m.lockDueMs = null;
        this.state.isLocked = true;
        fired.locked = true;
      }
    }
    return fired;
  }

  /** The host moved the dish (a restore or a sync): no snap onto the target on the next step. */
  cancelSnap(): void {
    this.memory.snapPending = false;
  }

  update(input: PedestalInput): PedestalOutput {
    const s = this.state;
    const m = this.memory;
    this.setSupply(input.hasSupply ?? true);
    s.isAcuFaulted = input.isAcuFaulted ?? false;
    if (input.windSpeedMps !== undefined) s.windSpeedMps = Math.max(0, input.windSpeedMps);
    m.hasArrived = false;
    const frameDtS = this.advanceClock(input.frameMs);
    this.runDueTimers();

    const automation = !s.isAcuFaulted;
    const { prediction } = input;
    if (automation && s.trackingMode === 'program-track' && s.targetId !== null && this.canCommand) {
      if (prediction) this.followPrediction(prediction);
      if (m.snapPending) this.snapToTarget();
    }
    m.snapPending = false;
    // The offsets this step's target was built with. The step track may move them; the target follows next step.
    const offsets = this.targetOffsets();

    if (automation && this.stepTrack.state.isEnabled && this.canCommand) {
      const beaconLock = this.stepTrack.update({
        azDeg: s.azimuthDeg,
        elDeg: s.elevationDeg,
        targetAzDeg: s.targetAzimuthDeg,
        targetElDeg: s.targetElevationDeg,
        beamwidthDeg: input.beamwidthDeg,
        // Read only if the loop takes it: a host may measure on demand.
        get beaconCnDb() {
          return input.beaconCnDb;
        },
      });
      if (beaconLock !== null) {
        s.isBeaconLocked = beaconLock;
        s.isLocked = beaconLock;
      }
    }

    this.slew(frameDtS, offsets, input);

    if (automation && s.trackingMode === 'program-track' && s.targetId !== null) {
      this.checkProgramTrackLock(input);
      this.checkProgramTrackArrival(input);
    }
    this.updateBeacon(input.beaconCnDb);
    return this.outputs;
  }

  conditions(): PedestalCondition[] {
    const s = this.state;
    if (!this.isLivePowered) return [];
    const found: PedestalCondition[] = [];
    if (s.fault) found.push({ ...s.fault });
    if (!s.isOperational) found.push({ code: 'pedestal.not-operational' });
    if (s.isAcuFaulted) found.push({ code: 'pedestal.acu-fault' });
    if (s.isAutoTrackEnabled && !s.isLocked && !s.isBeaconLocked) found.push({ code: 'pedestal.acquiring' });
    if (!s.isLocked && s.isAutoTrackSwitchUp && !s.isAutoTrackEnabled) found.push({ code: 'pedestal.auto-track-failed' });
    if (Math.abs(s.polarizationDeg) > HIGH_POLARIZATION_DEG) {
      found.push({ code: 'pedestal.high-polarization', polarizationDeg: s.polarizationDeg });
    }
    if (s.isOperational && s.trackingMode === 'manual') found.push({ code: 'pedestal.manual' });
    return found;
  }

  /** The control unit starts up again after the plant was out. The mode and the target stay as they were. */
  private setSupply(hasSupply: boolean): void {
    const s = this.state;
    if (hasSupply === s.hasSupply) return;
    s.hasSupply = hasSupply;
    s.isOperational = false;
    this.memory.lockDueMs = null;
    this.memory.powerUpDueMs = hasSupply && s.isPowered ? this.ctx.clock.runMs() + PEDESTAL_POWER_UP_MS : null;
  }

  /** The power switch. The control unit is operational 3 s after power-on. */
  setPower(isPowered: boolean): void {
    const s = this.state;
    s.isPowered = isPowered;
    if (isPowered) {
      // Without supply the delay starts when the plant comes back.
      if (!s.isOperational && s.hasSupply) this.memory.powerUpDueMs ??= this.ctx.clock.runMs() + PEDESTAL_POWER_UP_MS;
      return;
    }
    s.isOperational = false;
    this.memory.powerUpDueMs = null;
    this.memory.lockDueMs = null;
    s.isLocked = false;
    s.isBeaconLocked = false;
    s.isAutoTrackEnabled = false;
    s.isAutoTrackSwitchUp = false;
    // The operator arms step track again after power-up.
    this.stepTrack.stop();
    s.trackingMode = 'manual';
    this.holdPosition();
  }

  /** STOW and MAINT wait for `apply()` with their park elevation. MANUAL and PROGRAM TRACK switch at once. */
  stageTrackingMode(mode: TrackingMode): void {
    if (!this.canCommand) return;
    const isPark = mode === 'stow' || mode === 'maintenance';
    if (!isPark || mode === this.state.trackingMode) {
      this.setTrackingMode(mode);
      return;
    }
    this.state.stagedTrackingMode = mode;
    this.state.stagedElevationDeg = mode === 'stow' ? STOW_ELEVATION_DEG : MAINTENANCE_ELEVATION_DEG;
  }

  /** Switches the mode at once. It drops lock, target and step track. A park move still waits for `apply()`. */
  setTrackingMode(mode: TrackingMode): void {
    if (!this.canCommand) return;
    const s = this.state;
    s.stagedTrackingMode = null;
    // A travel fault belongs to the command or the track before.
    s.fault = null;
    this.memory.lockDueMs = null;
    this.stepTrack.stop();
    s.trackingMode = mode;
    s.isLocked = false;
    s.isBeaconLocked = false;
    s.isAutoTrackEnabled = false;
    s.isAutoTrackSwitchUp = false;
    this.stepTrack.state.beaconCnDb = null;
    s.targetId = null;
    if (mode === 'stow') s.stagedElevationDeg = STOW_ELEVATION_DEG;
    else if (mode === 'maintenance') s.stagedElevationDeg = MAINTENANCE_ELEVATION_DEG;
    else this.holdPosition();
  }

  /**
   * Names the program-track target. `prediction` marks a new target as a move at once when program track is running.
   */
  setTarget(targetId: TargetId | null, prediction: Direction | null = null): void {
    const s = this.state;
    const isNew = targetId !== s.targetId;
    s.targetId = targetId;
    if (targetId !== null && prediction && isNew && s.trackingMode === 'program-track' && this.canCommand) {
      const { azDeg, elDeg } = this.withinTravel(prediction);
      this.markRepositioningIfAway(azDeg, elDeg);
    }
    if (isNew) this.rearmStepTrack();
  }

  /** Commands a move to the target's predicted direction by the shorter way round. */
  moveToTarget(prediction: Direction | null): void {
    const s = this.state;
    if (!this.canCommand || s.targetId === null) return;
    // Without a prediction only the step track starts over.
    if (!prediction) {
      this.rearmStepTrack();
      return;
    }
    this.commandTrack(prediction);
    this.markRepositioningIfAway(s.targetAzimuthDeg, s.targetElevationDeg);
    this.rearmStepTrack();
  }

  /**
   * The auto-track switch. `acquired` is the direction of the strongest carrier the host's receiver hears in the main
   * lobe, or null when there is none.
   */
  setAutoTrack(isSwitchUp: boolean, acquired: Direction | null = null): void {
    if (!this.canCommand) return;
    const s = this.state;
    this.memory.lockDueMs = null;
    s.isAutoTrackSwitchUp = isSwitchUp;
    s.isAutoTrackEnabled = isSwitchUp;
    if (isSwitchUp && acquired) {
      this.commandTrack(acquired);
      this.memory.lockDueMs = this.ctx.clock.runMs() + AUTO_TRACK_ACQUIRE_MS;
    } else {
      s.isAutoTrackEnabled = false;
      s.isLocked = false;
    }
  }

  /**
   * Puts the dish at a position at once, at rest and inside its travel, for a setup or a restore. It is not something
   * a pedestal can do: an operator uses `setAzimuth`, `setElevation` or the staged commands, which the servo drives to.
   */
  placeAt(position: Partial<Direction>): void {
    const s = this.state;
    const [minAz, maxAz] = this.azRangeDeg;
    const [minEl, maxEl] = this.elRangeDeg;
    s.azimuthDeg = Math.max(minAz, Math.min(maxAz, position.azDeg ?? s.azimuthDeg));
    s.elevationDeg = Math.max(minEl, Math.min(maxEl, position.elDeg ?? s.elevationDeg));
    s.targetAzimuthDeg = s.azimuthDeg;
    s.targetElevationDeg = s.elevationDeg;
    s.isSlewing = false;
    s.isLocked = false;
    s.isBeaconLocked = false;
    const m = this.memory;
    m.azRateDegS = 0;
    m.elRateDegS = 0;
    // The next command is not a step from the position before.
    m.lastTargetAzDeg = null;
    m.lastTargetElDeg = null;
    m.arrivalPending = false;
    m.snapPending = false;
    m.lockDueMs = null;
  }

  /** Commands an azimuth in MANUAL. The servo drives there. Outside the travel it raises a fault and does not move. */
  setAzimuth(azimuthDeg: number): void {
    if (!this.canCommand || this.state.trackingMode !== 'manual') return;
    this.state.fault = null;
    this.commandAzimuth(azimuthDeg);
  }

  /** The same for the elevation. */
  setElevation(elevationDeg: number): void {
    if (!this.canCommand || this.state.trackingMode !== 'manual') return;
    this.state.fault = null;
    this.commandElevation(elevationDeg);
  }

  /** Commands the feed rotator. */
  setPolarization(polarizationDeg: number): void {
    if (this.canCommand) this.state.targetPolarizationDeg = clampPolarization(polarizationDeg);
  }

  /** Starts a linear feed at its target's skew, actual and commanded. */
  seedPolarization(skewDeg: number): void {
    if ((this.config.polType ?? 'linear') !== 'linear' || !Number.isFinite(skewDeg)) return;
    this.state.polarizationDeg = clampPolarization(skewDeg);
    this.state.targetPolarizationDeg = this.state.polarizationDeg;
  }

  /** Moves the commanded azimuth, so repeated steps add up while the dish is still on its way. */
  adjustAzimuth(deltaDeg: number): void {
    this.setAzimuth(this.state.targetAzimuthDeg + deltaDeg);
  }

  /** Moves the commanded elevation, and stops at the end of the travel. */
  adjustElevation(deltaDeg: number): void {
    const [min, max] = this.elRangeDeg;
    this.setElevation(Math.max(min, Math.min(max, this.state.targetElevationDeg + deltaDeg)));
  }

  adjustPolarization(deltaDeg: number): void {
    this.setPolarization(this.state.targetPolarizationDeg + deltaDeg);
  }

  stageAzimuth(deltaDeg: number): void {
    const s = this.state;
    if (!this.canCommand || s.trackingMode !== 'manual') return;
    const azimuth = (s.stagedAzimuthDeg ?? s.targetAzimuthDeg) + deltaDeg;
    s.stagedAzimuthDeg = this.config.azContinuous ? normalizeAzimuth(azimuth) : azimuth;
  }

  stageElevation(deltaDeg: number): void {
    const s = this.state;
    if (!this.canCommand || s.trackingMode !== 'manual') return;
    const [min, max] = this.elRangeDeg;
    s.stagedElevationDeg = Math.max(min, Math.min(max, (s.stagedElevationDeg ?? s.targetElevationDeg) + deltaDeg));
  }

  stagePolarization(deltaDeg: number): void {
    const s = this.state;
    if (!this.canCommand) return;
    s.stagedPolarizationDeg = clampPolarization((s.stagedPolarizationDeg ?? s.targetPolarizationDeg) + deltaDeg);
  }

  /** Commits the staged commands. A command outside the travel limits raises a fault and stops there. */
  apply(): void {
    if (!this.canCommand) return;
    const s = this.state;
    if (s.stagedTrackingMode) this.setTrackingMode(s.stagedTrackingMode);
    s.fault = null;

    if (s.stagedAzimuthDeg !== null) {
      if (!this.commandAzimuth(s.stagedAzimuthDeg)) return;
      s.stagedAzimuthDeg = null;
    }
    if (s.stagedElevationDeg !== null) {
      if (!this.commandElevation(s.stagedElevationDeg)) return;
      s.stagedElevationDeg = null;
    }
    if (s.stagedPolarizationDeg !== null) {
      s.targetPolarizationDeg = s.stagedPolarizationDeg;
      s.stagedPolarizationDeg = null;
    }
  }

  /** Gives the servo an azimuth. False, with a fault, when it is outside the travel. */
  private commandAzimuth(valueDeg: number): boolean {
    const s = this.state;
    const [min, max] = this.azRangeDeg;
    if (!(valueDeg >= min && valueDeg <= max)) {
      s.fault = { code: 'pedestal.azimuth-limit', valueDeg, minDeg: min, maxDeg: max };
      return false;
    }
    // A continuous mount has no cable wrap, so it takes the shorter way.
    s.targetAzimuthDeg = this.config.azContinuous ? shortestPathAzimuth(s.azimuthDeg, valueDeg) : valueDeg;
    this.leaveTrack();
    return true;
  }

  private commandElevation(valueDeg: number): boolean {
    const s = this.state;
    const [min, max] = this.elRangeDeg;
    if (!(valueDeg >= min && valueDeg <= max)) {
      s.fault = { code: 'pedestal.elevation-limit', valueDeg, minDeg: min, maxDeg: max };
      return false;
    }
    s.targetElevationDeg = valueDeg;
    this.leaveTrack();
    return true;
  }

  /** A commanded position ends the lock and the automatic track. */
  private leaveTrack(): void {
    this.state.isLocked = false;
    this.state.isAutoTrackEnabled = false;
    this.memory.lockDueMs = null;
  }

  discard(): void {
    this.clearStaged();
    this.state.fault = null;
  }

  /** Arms or disarms step track. Only in program track. */
  setStepTrack(isEnabled: boolean): void {
    const s = this.state;
    if (!this.canCommand || s.trackingMode !== 'program-track') return;
    if (!isEnabled) {
      this.stopStepTrack();
      return;
    }
    this.stepTrack.start();
    s.isAutoTrackEnabled = true;
    s.isAutoTrackSwitchUp = true;
  }

  /** Disarms step track from any state, powered or not. */
  stopStepTrack(): void {
    this.stepTrack.stop();
    this.state.isBeaconLocked = false;
    this.state.isAutoTrackEnabled = false;
    this.state.isAutoTrackSwitchUp = false;
  }

  private rearmStepTrack(): void {
    if (!this.stepTrack.state.isEnabled || !this.isLivePowered) return;
    this.stepTrack.clearOffsets();
    this.state.isAutoTrackEnabled = true;
    this.state.isAutoTrackSwitchUp = true;
    this.stepTrack.start();
  }

  private clearStaged(): void {
    const s = this.state;
    s.stagedAzimuthDeg = null;
    s.stagedElevationDeg = null;
    s.stagedPolarizationDeg = null;
    s.stagedTrackingMode = null;
  }

  /** Commands the present position, so nothing moves, and drops the staged commands. */
  private holdPosition(): void {
    const s = this.state;
    s.targetAzimuthDeg = s.azimuthDeg;
    s.targetElevationDeg = s.elevationDeg;
    s.targetPolarizationDeg = s.polarizationDeg;
    this.clearStaged();
  }

  private markRepositioningIfAway(azDeg: number, elDeg: number): void {
    const s = this.state;
    if (Math.max(Math.abs(azDeg - s.azimuthDeg), Math.abs(elDeg - s.elevationDeg)) <= ON_TARGET_DEG) return;
    s.isSlewing = true;
    s.isLocked = false;
    s.isBeaconLocked = false;
  }

  /**
   * Returns the servo's time step, s, and banks a clock jump as slew budget. A jump is UTC (`nowMs`) moving further
   * than run time did.
   */
  private advanceClock(givenFrameMs: number | undefined): number {
    const m = this.memory;
    const runMs = this.ctx.clock.runMs();
    const utcMs = this.ctx.clock.nowMs();
    const delta = m.lastRunMs === null ? 0 : runMs - m.lastRunMs;
    // Without a previous step, or after a clock reset, assume 60 Hz.
    const stepMs = givenFrameMs ?? delta;
    const frameMs = Number.isFinite(stepMs) && stepMs > 0 ? stepMs : DEFAULT_FRAME_MS;
    if (m.lastUtcMs !== null && utcMs - m.lastUtcMs > frameMs + SKIP_DETECT_MS) {
      m.skipBudgetMs += utcMs - m.lastUtcMs;
      m.skipFramesLeft = 2;
    }
    m.lastRunMs = runMs;
    m.lastUtcMs = utcMs;
    return Math.min(frameMs, MAX_FRAME_MS) / 1000;
  }

  private targetOffsets(): { az: number; el: number } {
    if (this.state.trackingMode !== 'program-track' || !this.stepTrack.state.isEnabled) return { az: 0, el: 0 };
    return { az: this.stepTrack.state.azOffsetDeg, el: this.stepTrack.state.elOffsetDeg };
  }

  /** Azimuth travel [min, max], degrees. Null when it is continuous. */
  get azTravelDeg(): [number, number] | null {
    return this.config.azContinuous ? null : this.azRangeDeg;
  }

  get maxRateDegS(): number {
    return this.config.maxRateDegS ?? DEFAULT_MAX_RATE_DEG_S;
  }

  private get azRangeDeg(): [number, number] {
    return this.config.azContinuous ? [-Infinity, Infinity] : (this.config.azRangeDeg ?? DEFAULT_AZ_RANGE_DEG);
  }

  private get elRangeDeg(): [number, number] {
    return this.config.elRangeDeg ?? DEFAULT_EL_RANGE_DEG;
  }

  /**
   * The nearest position inside the travel that points at a direction. Past the end of the azimuth travel it is a turn
   * back. Without a turn in range it is the end of the travel, with a fault. A target below or above the elevation
   * travel is normal for a track, which waits for it at the end: no fault.
   */
  private withinTravel(to: PredictedDirection): Direction & { fault: TravelFault | null } {
    const [min, max] = this.azRangeDeg;
    const [minEl, maxEl] = this.elRangeDeg;
    const elDeg = Math.max(minEl, Math.min(maxEl, to.elDeg));
    const near = shortestPathAzimuth(to.nearAzDeg ?? this.state.azimuthDeg, to.azDeg);
    let azDeg = near;
    if (near > max) azDeg = near - 360 * Math.ceil((near - max) / 360);
    else if (near < min) azDeg = near + 360 * Math.ceil((min - near) / 360);
    if (azDeg >= min && azDeg <= max) return { azDeg, elDeg, fault: null };
    return {
      azDeg: Math.max(min, Math.min(max, near)),
      elDeg,
      fault: { code: 'pedestal.azimuth-limit', valueDeg: near, minDeg: min, maxDeg: max },
    };
  }

  /** Commands the servo to a tracked direction, as far as the travel goes. */
  private commandTrack(to: PredictedDirection): void {
    const s = this.state;
    const { azDeg, elDeg, fault } = this.withinTravel(to);
    s.targetAzimuthDeg = azDeg;
    s.targetElevationDeg = elDeg;
    s.fault = fault;
  }

  private followPrediction(prediction: PredictedDirection): void {
    const s = this.state;
    const offsets = this.targetOffsets();
    this.commandTrack({ azDeg: prediction.azDeg + offsets.az, elDeg: prediction.elDeg + offsets.el, nearAzDeg: prediction.nearAzDeg });
    const skew = prediction.polarizationSkewDeg;
    if ((this.config.polType ?? 'linear') === 'linear' && skew !== undefined && Number.isFinite(skew)) {
      s.targetPolarizationDeg = clampPolarization(skew);
    }
  }

  private snapToTarget(): void {
    const s = this.state;
    s.azimuthDeg = s.targetAzimuthDeg;
    s.elevationDeg = s.targetElevationDeg;
    s.polarizationDeg = s.targetPolarizationDeg;
    this.memory.azRateDegS = 0;
    this.memory.elRateDegS = 0;
  }

  /**
   * Moves toward the target under the rate and acceleration limits. Each axis feeds the target's own rate forward, so
   * it follows a moving target without a standing lag, and brakes so it does not overshoot.
   */
  private slew(frameDtS: number, offsets: { az: number; el: number }, input: PedestalInput): void {
    const s = this.state;
    const m = this.memory;
    if (!this.canCommand) {
      m.azRateDegS = 0;
      m.elRateDegS = 0;
      m.lastTargetAzDeg = null;
      m.lastTargetElDeg = null;
      m.lastOffsetAzDeg = null;
      m.lastOffsetElDeg = null;
      return;
    }
    const maxRate = this.config.maxRateDegS ?? DEFAULT_MAX_RATE_DEG_S;
    const maxAccel = this.config.maxAccelDegS2 ?? maxRate;
    let budgetS = 0;
    const isClockSkip = m.skipFramesLeft > 0;
    if (isClockSkip) {
      budgetS = m.skipBudgetMs / 1000;
      m.skipFramesLeft -= 1;
      if (m.skipFramesLeft === 0) m.skipBudgetMs = 0;
    }

    const targetAzRate = targetRate(m.lastTargetAzDeg, s.targetAzimuthDeg, frameDtS, maxRate);
    const targetElRate = targetRate(m.lastTargetElDeg, s.targetElevationDeg, frameDtS, maxRate);
    if (this.isCommandedStep(frameDtS, maxRate, isClockSkip, offsets)) m.arrivalPending = true;
    m.lastTargetAzDeg = s.targetAzimuthDeg;
    m.lastTargetElDeg = s.targetElevationDeg;
    m.lastOffsetAzDeg = offsets.az;
    m.lastOffsetElDeg = offsets.el;

    let isMoving = false;
    if (budgetS > 0) {
      // A clock jump: spend it at the rate limit and arrive on the target's own rate.
      const reach = maxRate * (budgetS + frameDtS);
      const azDiff = s.targetAzimuthDeg - s.azimuthDeg;
      const elDiff = s.targetElevationDeg - s.elevationDeg;
      isMoving = Math.abs(azDiff) > 0.001 || Math.abs(elDiff) > 0.001;
      s.azimuthDeg += Math.sign(azDiff) * Math.min(Math.abs(azDiff), reach);
      s.elevationDeg += Math.sign(elDiff) * Math.min(Math.abs(elDiff), reach);
      m.azRateDegS = Math.abs(azDiff) <= reach ? targetAzRate : Math.sign(azDiff) * maxRate;
      m.elRateDegS = Math.abs(elDiff) <= reach ? targetElRate : Math.sign(elDiff) * maxRate;
    } else {
      const az = servoAxisStep(s.azimuthDeg, s.targetAzimuthDeg, m.azRateDegS, targetAzRate, maxRate, maxAccel, frameDtS);
      const el = servoAxisStep(s.elevationDeg, s.targetElevationDeg, m.elRateDegS, targetElRate, maxRate, maxAccel, frameDtS);
      isMoving = az.moving || el.moving;
      s.azimuthDeg = az.position;
      s.elevationDeg = el.position;
      m.azRateDegS = az.rate;
      m.elRateDegS = el.rate;
    }

    // The feed rotator: faster than the main axes and too light for acceleration to matter.
    const polDiff = s.targetPolarizationDeg - s.polarizationDeg;
    if (Math.abs(polDiff) > 0.001) {
      s.polarizationDeg += Math.sign(polDiff) * Math.min(Math.abs(polDiff), maxRate * 2 * (frameDtS + budgetS));
      isMoving = true;
    }

    const wasSlewing = s.isSlewing;
    s.isSlewing = isMoving;
    if (!isMoving) {
      if (wasSlewing) this.reportArrival(input);
      // A command that needed no move has no arrival.
      m.arrivalPending = false;
    }
  }

  /**
   * The commanded target stepped in this step: a command, not a tracker following. In program track only a jump the
   * pedestal could not follow counts, net of the step-track offsets, and never during a clock jump.
   */
  private isCommandedStep(frameDtS: number, maxRate: number, isClockSkip: boolean, offsets: { az: number; el: number }): boolean {
    const s = this.state;
    const m = this.memory;
    if (m.lastTargetAzDeg === null || m.lastTargetElDeg === null) return false;
    const dAz = s.targetAzimuthDeg - m.lastTargetAzDeg;
    const dEl = s.targetElevationDeg - m.lastTargetElDeg;
    if (s.trackingMode !== 'program-track') return Math.max(Math.abs(dAz), Math.abs(dEl)) > COMMAND_STEP_EPSILON_DEG;
    const step = Math.max(
      Math.abs(dAz - (offsets.az - (m.lastOffsetAzDeg ?? 0))),
      Math.abs(dEl - (offsets.el - (m.lastOffsetElDeg ?? 0))),
    );
    return step > ON_TARGET_DEG && !isClockSkip && step / frameDtS > maxRate * 3;
  }

  private reportArrival(input: PedestalInput): void {
    if (!this.memory.arrivalPending) return;
    this.memory.arrivalPending = false;
    this.memory.hasArrived = true;
    input.onArrival?.();
  }

  /** A program track on a moving target never stops slewing: it has arrived once it holds lock on the target. */
  private checkProgramTrackArrival(input: PedestalInput): void {
    const s = this.state;
    if (!this.memory.arrivalPending || !s.isSlewing || !s.isLocked) return;
    const error = Math.max(Math.abs(s.targetAzimuthDeg - s.azimuthDeg), Math.abs(s.targetElevationDeg - s.elevationDeg));
    if (error <= ON_TARGET_DEG) this.reportArrival(input);
  }

  /**
   * Locked while the pedestal is on the commanded track, judged from the encoders: a stale prediction reads locked,
   * and wind and jitter are not seen.
   */
  private checkProgramTrackLock(input: PedestalInput): void {
    const { prediction } = input;
    if (!prediction) {
      this.setTrackLock(false, input);
      return;
    }
    const offsets = this.stepTrack.state.isEnabled
      ? { az: this.stepTrack.state.azOffsetDeg, el: this.stepTrack.state.elOffsetDeg }
      : { az: 0, el: 0 };
    const commanded = {
      azDeg: prediction.azDeg + offsets.az,
      elDeg: Math.max(0, Math.min(90, prediction.elDeg + offsets.el)),
    };
    const lossDb = input.patternLossDb(this.separationDeg(commanded));
    this.setTrackLock(commanded.elDeg > 0 && lossDb < PROGRAM_TRACK_LOCK_LOSS_DB, input);
  }

  private setTrackLock(isLocked: boolean, input: PedestalInput): void {
    if (this.state.isLocked === isLocked) return;
    this.state.isLocked = isLocked;
    input.onTrackLockChange?.();
  }

  private updateBeacon(cnDb: number | null | undefined): void {
    const s = this.state;
    if (!this.canCommand || s.isAcuFaulted) {
      this.stepTrack.state.beaconCnDb = null;
      if (s.isAcuFaulted) {
        s.isBeaconLocked = false;
        s.isLocked = false;
      }
      return;
    }
    // No beacon receiver: leave the readout alone.
    if (cnDb === undefined) return;
    const smoothed = this.stepTrack.readBeacon(cnDb);
    // With step track armed the loop's own centre readings decide the lock.
    if (this.stepTrack.state.isEnabled) return;
    s.isBeaconLocked = smoothed !== null && !this.isRepositioning && smoothed >= BEACON_LOCK_CN_DB;
  }
}

/** Azimuth wrapped to 0 to 360, degrees. */
export function normalizeAzimuth(azimuthDeg: number): number {
  return ((azimuthDeg % 360) + 360) % 360;
}

/**
 * The azimuth, possibly outside 0 to 360, that reaches `azimuthDeg` from `currentDeg` by the shorter way, whatever
 * number of turns `currentDeg` has made.
 */
export function shortestPathAzimuth(currentDeg: number, azimuthDeg: number): number {
  const diff = (azimuthDeg - currentDeg) % 360;
  return currentDeg + (diff > 180 ? diff - 360 : diff < -180 ? diff + 360 : diff);
}

function clampPolarization(deg: number): number {
  return Math.max(-90, Math.min(90, deg));
}

/** Rate of the commanded target, deg/s. A jump the pedestal could not follow is not a rate. */
function targetRate(last: number | null, now: number, dtS: number, maxRate: number): number {
  if (last === null) return 0;
  const rate = (now - last) / dtS;
  return Math.abs(rate) > maxRate * 3 ? 0 : rate;
}

/**
 * One servo step on one axis: chase the target with its rate fed forward, a braking curve sqrt(2 a |error|) toward
 * it, and the rate and acceleration limits. Lands on the target when it would cross it.
 */
function servoAxisStep(
  position: number,
  target: number,
  rate: number,
  targetRateDegS: number,
  maxRate: number,
  maxAccel: number,
  dtS: number,
): { position: number; rate: number; moving: boolean } {
  const error = target - position;
  if (Math.abs(error) <= 0.001 && Math.abs(rate - targetRateDegS) <= maxAccel * dtS) {
    return { position: target, rate: targetRateDegS, moving: false };
  }
  const closing = Math.sign(error) * Math.min(maxRate, Math.sqrt(2 * maxAccel * Math.abs(error)));
  const desired = Math.max(-maxRate, Math.min(maxRate, targetRateDegS + closing));
  const newRate = rate + Math.max(-maxAccel * dtS, Math.min(maxAccel * dtS, desired - rate));
  const step = newRate * dtS;
  if (Math.sign(error) !== 0 && Math.sign(error - step) !== Math.sign(error) && Math.abs(error) <= Math.abs(step)) {
    return { position: target, rate: targetRateDegS, moving: true };
  }
  return { position: position + step, rate: newRate, moving: true };
}
