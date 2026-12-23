/**
 * Step track: a dither hill-climb on the measured beacon, and the beacon readout of the tracking receiver.
 *
 * On one axis at a time it reads the beacon C/N where it is, steps the offset by a tenth of a beamwidth
 * (cross-elevation, so the azimuth step is divided by cos el), reads again and keeps the step that reads higher.
 * Each reading waits for the pedestal to arrive and settle, then averages the C/N over a dwell. It sees only the
 * beacon, never where the target really is. `Pedestal` owns one and passes it the pointing.
 */
import type { EquipmentContext } from './context';
import { dbToLinearPower, linearPowerToDb } from './db';
import { replaceState } from './restore';

/** Step size as a fraction of the -3 dB beamwidth */
export const STEP_TRACK_STEP_FRACTION = 0.1;
/** Time the pedestal is given to settle after arriving at a step, ms */
export const STEP_TRACK_SETTLE_MS = 500;
/** Beacon integration time per reading, ms */
export const STEP_TRACK_DWELL_MS = 1000;
/** A step must beat the centre by this much to be taken, dB */
export const STEP_TRACK_HYSTERESIS_DB = 0.02;
/** Arrival tolerance as a fraction of the step */
const ARRIVAL_FRACTION = 0.1;
/** The servo rests within this of its command, so no arrival is judged tighter, degrees */
const SERVO_REST_DEG = 0.001;
/** C/N in the tracking bandwidth at which the beacon is locked, dB */
export const BEACON_LOCK_CN_DB = 6.5;
/** C/N below which the loop has no beacon to climb, dB */
export const BEACON_DETECT_CN_DB = 3;
/** C/N of a lock with margin, dB */
export const BEACON_STABLE_CN_DB = 8;
/** Lowest C/N a beacon receiver reports, dB. Below it there is no beacon. */
export const BEACON_CN_FLOOR_DB = -20;
/** Weight of the newest reading in the displayed C/N */
const BEACON_SMOOTHING = 0.3;

/** The beacon C/N to report, or null when there is no usable beacon signal. */
export function usableBeaconCn(cnDb: number | null, isReceiverPowered: boolean): number | null {
  if (!isReceiverPowered || cnDb === null || !Number.isFinite(cnDb) || cnDb < BEACON_CN_FLOOR_DB) return null;
  return cnDb;
}

export type StepTrackAxis = 'az' | 'el';
export type StepTrackPhase = 'center' | 'plus' | 'minus';

export interface StepTrackState {
  /** The operator has step track armed. */
  isEnabled: boolean;
  /** Offsets commanded on top of the predicted direction, degrees. */
  azOffsetDeg: number;
  elOffsetDeg: number;
  /** Displayed (smoothed) beacon C/N, dB. Null without a beacon. */
  beaconCnDb: number | null;
}

export interface StepTrackMemory {
  /** The loop is running. A state saved with step track armed but no memory holds its offsets and does not climb. */
  isActive: boolean;
  isSearching: boolean;
  isConverged: boolean;
  axis: StepTrackAxis;
  phase: StepTrackPhase;
  /** Offsets the climb holds, without the probe. */
  held: { az: number; el: number };
  /** Direction that last improved each axis. It is probed first next time. */
  lastDir: { az: number; el: number };
  centerCnDb: number | null;
  probeDir: number;
  probesThisCycle: number;
  /** Run time the pedestal arrived at the current step. Null while it has not. */
  arrivedAtMs: number | null;
  /** Run time the current dwell started. Null while slewing or settling. */
  dwellStartMs: number | null;
  sumLinear: number;
  samples: number;
  sawNoBeacon: boolean;
  quietCycles: number;
  startMs: number;
  convergedAtMs: number | null;
  lastMeasuredCnDb: number | null;
}

export interface StepTrackInput {
  /** Actual and commanded pointing, degrees. */
  azDeg: number;
  elDeg: number;
  targetAzDeg: number;
  targetElDeg: number;
  /** -3 dB beamwidth at the tracking frequency, degrees. */
  beamwidthDeg: number;
  /** Beacon C/N of this step in the tracking bandwidth, dB. Null or absent without a beacon. */
  beaconCnDb?: number | null;
}

export class StepTrack {
  readonly state: StepTrackState;
  private memory: StepTrackMemory;

  static defaultState(): StepTrackState {
    return { isEnabled: false, azOffsetDeg: 0, elOffsetDeg: 0, beaconCnDb: null };
  }

  private static defaultMemory(): StepTrackMemory {
    return {
      isActive: false,
      isSearching: false,
      isConverged: false,
      axis: 'az',
      phase: 'center',
      held: { az: 0, el: 0 },
      lastDir: { az: 1, el: 1 },
      centerCnDb: null,
      probeDir: 1,
      probesThisCycle: 0,
      arrivedAtMs: null,
      dwellStartMs: null,
      sumLinear: 0,
      samples: 0,
      sawNoBeacon: false,
      quietCycles: 0,
      startMs: 0,
      convergedAtMs: null,
      lastMeasuredCnDb: null,
    };
  }

  /**
   * @param host a state object of the host to work on, for a host that keeps the state in its own format (accessors
   *   are fine). It is used as it is, and `state` is then ignored.
   */
  constructor(
    private readonly ctx: EquipmentContext,
    state: Partial<StepTrackState> = {},
    memory?: StepTrackMemory,
    host?: StepTrackState,
  ) {
    this.state = host ?? { ...StepTrack.defaultState(), ...state };
    this.memory = memory ? structuredClone(memory) : StepTrack.defaultMemory();
  }

  restore(saved: { state: Partial<StepTrackState>; memory?: StepTrackMemory }): void {
    replaceState(this.state, { ...StepTrack.defaultState(), ...saved.state });
    this.memory = saved.memory ? structuredClone(saved.memory) : StepTrack.defaultMemory();
  }

  snapshot(): { state: StepTrackState; memory: StepTrackMemory } {
    return { state: { ...this.state }, memory: structuredClone(this.memory) };
  }

  get isActive(): boolean {
    return this.memory.isActive;
  }

  /** Armed with no beacon to climb: it holds its pointing and keeps reading until one comes up. */
  get isSearching(): boolean {
    return this.memory.isActive && this.memory.isSearching;
  }

  /** A full pass over both axes found no better step. */
  get isConverged(): boolean {
    return this.memory.isConverged;
  }

  get isLockStable(): boolean {
    const cn = this.state.beaconCnDb;
    return cn !== null && cn >= BEACON_STABLE_CN_DB;
  }

  /** Run time from the start to the first convergence, ms. Null until then. */
  get convergedAfterMs(): number | null {
    const { convergedAtMs, startMs } = this.memory;
    return convergedAtMs === null ? null : convergedAtMs - startMs;
  }

  /** Starts, or starts again, from the present offsets. */
  start(): void {
    const m = this.memory;
    this.state.isEnabled = true;
    m.isActive = true;
    m.isConverged = false;
    m.convergedAtMs = null;
    m.startMs = this.ctx.clock.runMs();
    m.held = { az: this.state.azOffsetDeg, el: this.state.elOffsetDeg };
    m.axis = 'az';
    m.quietCycles = 0;
    m.lastMeasuredCnDb = null;
    m.isSearching = false;
    this.beginCycle();
    // The dish may still be on its way to the target.
    m.arrivedAtMs = null;
  }

  /** Disarms and removes the offsets. */
  stop(): void {
    this.memory.isActive = false;
    this.memory.isSearching = false;
    this.state.isEnabled = false;
    this.clearOffsets();
  }

  /** Offsets to zero. A running loop climbs again from there. */
  clearOffsets(): void {
    const m = this.memory;
    m.held = { az: 0, el: 0 };
    if (m.isActive) {
      m.isConverged = false;
      m.quietCycles = 0;
      this.beginCycle();
    } else {
      this.state.azOffsetDeg = 0;
      this.state.elOffsetDeg = 0;
    }
  }

  /** Step size on an axis, degrees of that axis. */
  stepDeg(axis: StepTrackAxis, beamwidthDeg: number, elDeg: number): number {
    const step = beamwidthDeg * STEP_TRACK_STEP_FRACTION;
    if (axis === 'el') return step;
    return step / Math.cos((Math.min(85, Math.max(0, elDeg)) * Math.PI) / 180);
  }

  /** Feeds one beacon reading to the displayed C/N. Returns the smoothed value. */
  readBeacon(cnDb: number | null): number | null {
    const previous = this.state.beaconCnDb;
    this.state.beaconCnDb =
      cnDb === null ? null : previous === null ? cnDb : BEACON_SMOOTHING * cnDb + (1 - BEACON_SMOOTHING) * previous;
    return this.state.beaconCnDb;
  }

  /**
   * One step of the loop. Returns the beacon lock when a centre reading finished, else null. New offsets are in
   * `state`.
   */
  update(input: StepTrackInput): boolean | null {
    const m = this.memory;
    if (!m.isActive) return null;
    const now = this.ctx.clock.runMs();
    // A host may reset its clock. Time the settle and the dwell again rather than wait for the old time.
    if (m.arrivedAtMs !== null && m.arrivedAtMs > now) m.arrivedAtMs = now;
    if (m.dwellStartMs !== null && m.dwellStartMs > now) m.dwellStartMs = now;
    const step = this.stepDeg(m.axis, input.beamwidthDeg, input.elDeg);

    if (m.arrivedAtMs === null) {
      if (this.hasArrived(input, step)) m.arrivedAtMs = now;
      return null;
    }
    if (m.dwellStartMs === null) {
      if (now - m.arrivedAtMs < STEP_TRACK_SETTLE_MS) return null;
      m.dwellStartMs = now;
      m.sumLinear = 0;
      m.samples = 0;
      m.sawNoBeacon = false;
    }

    const cn = input.beaconCnDb ?? null;
    if (cn === null) {
      m.sawNoBeacon = true;
    } else {
      m.sumLinear += dbToLinearPower(cn);
      m.samples++;
    }
    if (now - m.dwellStartMs < STEP_TRACK_DWELL_MS) return null;

    const meanLinear = m.sumLinear / m.samples;
    const meanDb = Number.isFinite(meanLinear) ? linearPowerToDb(meanLinear) : meanLinear;
    const measured = m.samples > 0 && !m.sawNoBeacon ? meanDb : null;
    m.lastMeasuredCnDb = measured;
    return this.onReading(measured, input);
  }

  /** Judged from the pointing alone: whether the servo moved in the step before says nothing about a new command. */
  private hasArrived(input: StepTrackInput, step: number): boolean {
    const tolerance = Math.max(step * ARRIVAL_FRACTION, SERVO_REST_DEG);
    return Math.abs(input.targetAzDeg - input.azDeg) <= tolerance && Math.abs(input.targetElDeg - input.elDeg) <= tolerance;
  }

  private onReading(cn: number | null, input: StepTrackInput): boolean | null {
    const m = this.memory;
    const stepOf = () => this.stepDeg(m.axis, input.beamwidthDeg, input.elDeg);

    if (m.phase === 'center') {
      const isLocked = cn !== null && cn >= BEACON_LOCK_CN_DB;
      if (cn === null || cn < BEACON_DETECT_CN_DB) {
        m.isSearching = true;
        m.isConverged = false;
        m.quietCycles = 0;
        this.beginCycle();
        return false;
      }
      m.isSearching = false;
      m.centerCnDb = cn;
      m.probeDir = m.lastDir[m.axis];
      m.probesThisCycle = 0;
      this.goProbe(stepOf());
      return isLocked;
    }

    const center = m.centerCnDb ?? Number.NEGATIVE_INFINITY;
    if (cn !== null && cn > center + STEP_TRACK_HYSTERESIS_DB) {
      m.held[m.axis] += m.probeDir * stepOf();
      m.lastDir[m.axis] = m.probeDir;
      m.quietCycles = 0;
      this.nextAxis();
    } else if (m.probesThisCycle < 2) {
      m.probeDir = -m.probeDir;
      this.goProbe(stepOf());
    } else {
      m.quietCycles++;
      if (m.quietCycles >= 2 && !m.isConverged) {
        m.isConverged = true;
        m.convergedAtMs = this.ctx.clock.runMs();
      }
      this.nextAxis();
    }
    return null;
  }

  private goProbe(step: number): void {
    const m = this.memory;
    m.probesThisCycle++;
    m.phase = m.probeDir > 0 ? 'plus' : 'minus';
    const probe = { ...m.held };
    probe[m.axis] += m.probeDir * step;
    this.command(probe);
  }

  private nextAxis(): void {
    this.memory.axis = this.memory.axis === 'az' ? 'el' : 'az';
    this.beginCycle();
  }

  private beginCycle(): void {
    this.memory.phase = 'center';
    this.memory.centerCnDb = null;
    this.command(this.memory.held);
  }

  /** Commands offsets and restarts the arrive, settle and dwell sequence. */
  private command(offset: { az: number; el: number }): void {
    const moved = Math.abs(this.state.azOffsetDeg - offset.az) > 1e-9 || Math.abs(this.state.elOffsetDeg - offset.el) > 1e-9;
    this.state.azOffsetDeg = offset.az;
    this.state.elOffsetDeg = offset.el;
    // An unchanged command needs no travel.
    this.memory.arrivedAtMs = moved ? null : this.ctx.clock.runMs();
    this.memory.dwellStartMs = null;
  }
}
