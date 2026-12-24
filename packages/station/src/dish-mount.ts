import { Pedestal } from '@klgs/equipment';
import type { Direction, EquipmentContext, PedestalConfig, PedestalInput, PedestalSnapshot } from '@klgs/equipment';
import type { StationEquipmentView } from './types';

/** What the pedestal follows, in its own words. */
const TARGET = 'craft';
/** Longest step of the servo, ms. */
const SERVO_STEP_MS = 500;
/** Over a longer gap, or back in time, the dish is put on the prediction: it was tracking while nobody asked. */
const MAX_FOLLOW_MS = 10_000;
/** A dish on its way back from stow is on the track again when both axes are this close. Assumed: well inside the beam. */
const BACK_ON_TRACK_DEG = 1;

export interface DishMountSnapshot {
  atMs: number | null;
  pedestal: PedestalSnapshot;
  /** The control unit is broken. Not in a file from before it could break. */
  isFaulted?: boolean;
  /** The dish was sent back to track and is not there yet. Not in a file from before that was kept. */
  isLeavingStow?: boolean;
}

/** The pedestal on program track, moved in servo steps along the UTC of the station's clock. */
export class DishMount {
  readonly pedestal: Pedestal;
  /** UTC the pedestal has reached. Null before the first prediction. */
  private atMs: number | null = null;
  /** After a restore the dish is where it was, and drives to the target from there. */
  private isResumed = false;
  private isLeavingStow = false;
  /** The control unit is broken: the dish stays where its last command puts it, and takes no other. */
  isFaulted = false;

  constructor(private readonly ctx: EquipmentContext, config: PedestalConfig) {
    const now = () => this.atMs ?? 0;
    // Stowed at the zenith until the first prediction.
    this.pedestal = new Pedestal({ clock: { runMs: now, nowMs: now }, random: ctx.random }, config, {
      state: { trackingMode: 'program-track', targetId: TARGET, elevationDeg: 90, targetAzimuthDeg: 0, targetElevationDeg: 90 },
    });
  }

  /** The actual pointing. */
  get boresight(): Direction {
    return { azDeg: this.pedestal.normalizedAzimuthDeg, elDeg: this.pedestal.state.elevationDeg };
  }

  /** An operator can move the dish: its control unit works and has started. */
  private get canOperate(): boolean {
    return this.pedestal.isLivePowered && this.pedestal.state.isOperational && !this.isFaulted;
  }

  /** Sends the dish to its stow position. False: refused. */
  stow(): boolean {
    if (!this.canOperate) return false;
    this.pedestal.stageTrackingMode('stow');
    this.pedestal.apply();
    return true;
  }

  /** Returns the dish to the prediction. False: refused. */
  track(): boolean {
    if (!this.canOperate) return false;
    if (this.pedestal.state.trackingMode === 'program-track' && this.pedestal.state.targetId === TARGET) return true;
    if (this.pedestal.state.trackingMode === 'stow') this.isLeavingStow = true;
    this.pedestal.setTrackingMode('program-track');
    this.pedestal.setTarget(TARGET);
    return true;
  }

  /** Stowed, or on its way to or from stow. */
  get isAwayForStow(): boolean {
    return this.pedestal.state.trackingMode === 'stow' || this.isLeavingStow;
  }

  view(): StationEquipmentView['dish'] {
    const { trackingMode, isSlewing } = this.pedestal.state;
    const mode = trackingMode === 'program-track' ? 'track' : trackingMode === 'stow' ? 'stow' : 'other';
    return { mode, ...this.boresight, moving: isSlewing, conditions: this.pedestal.conditions().map((c) => c.code) };
  }

  /** Drives the dish up to now: to its stow position, or along the prediction. Without one a track holds. */
  update(predict: ((utcMs: number) => Direction) | null, servo: Pick<PedestalInput, 'hasSupply' | 'beamwidthDeg' | 'patternLossDb'>): void {
    // Before the first prediction the dish has not left the zenith, so there is nothing to drive.
    if (!predict && this.atMs === null) return;
    const utcMs = this.ctx.clock.nowMs();
    const gapMs = this.atMs === null ? Infinity : utcMs - this.atMs;
    if (Math.abs(gapMs) > MAX_FOLLOW_MS) {
      if (this.isResumed) this.restartClock();
      else if (predict) this.putOnTarget(predict(utcMs));
      this.atMs = utcMs;
    }
    this.isResumed = false;
    // A time slightly behind waits for the clock to catch up.
    while (this.atMs! < utcMs) {
      const frameMs = Math.min(SERVO_STEP_MS, utcMs - this.atMs!);
      this.atMs! += frameMs;
      this.pedestal.update({ ...servo, isAcuFaulted: this.isFaulted, prediction: predict?.(this.atMs!) ?? null, frameMs });
      if (predict) this.arrive();
    }
  }

  /** Ends the return from stow when the dish has reached where the track commands it. */
  private arrive(): void {
    const { azimuthDeg, targetAzimuthDeg, elevationDeg, targetElevationDeg, trackingMode } = this.pedestal.state;
    if (trackingMode !== 'program-track' || !this.canOperate) return;
    if (Math.max(Math.abs(targetAzimuthDeg - azimuthDeg), Math.abs(targetElevationDeg - elevationDeg)) <= BACK_ON_TRACK_DEG) this.isLeavingStow = false;
  }

  /** Only a dish that was able to follow is moved. One that is off, or that somebody parked, stays. */
  private putOnTarget({ azDeg, elDeg }: Direction): void {
    const { state, stepTrack } = this.pedestal;
    if (!(this.canOperate && !state.isAcuFaulted && state.trackingMode === 'program-track')) return;
    const el = Math.max(0, elDeg);
    this.pedestal.restore({
      state: { ...state, azimuthDeg: azDeg, elevationDeg: el, targetAzimuthDeg: azDeg, targetElevationDeg: el, isSlewing: false, isLocked: false, isBeaconLocked: false },
      stepTrack: stepTrack.snapshot(),
    });
    this.isLeavingStow = false;
  }

  /** The pedestal would take the time the station was off as time to slew. */
  private restartClock(): void {
    const { memory, ...saved } = this.pedestal.snapshot();
    this.pedestal.restore({ ...saved, memory: { ...memory, lastRunMs: null, lastUtcMs: null } });
  }

  snapshot(): DishMountSnapshot {
    return { atMs: this.atMs, pedestal: this.pedestal.snapshot(), isFaulted: this.isFaulted, isLeavingStow: this.isLeavingStow };
  }

  restore(saved: DishMountSnapshot): void {
    this.atMs = saved.atMs;
    this.pedestal.restore(saved.pedestal);
    this.isResumed = saved.atMs !== null;
    this.isFaulted = saved.isFaulted ?? false;
    this.isLeavingStow = saved.isLeavingStow ?? false;
  }
}
