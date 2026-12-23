import { Pedestal } from '@klgs/equipment';
import type { Direction, EquipmentContext, PedestalConfig, PedestalInput, PedestalSnapshot } from '@klgs/equipment';

/** What the pedestal follows, in its own words. */
const TARGET = 'craft';
/** Longest step of the servo, ms. */
const SERVO_STEP_MS = 500;
/** Over a longer gap, or back in time, the dish is put on the prediction: it was tracking while nobody asked. */
const MAX_FOLLOW_MS = 10_000;

export interface DishMountSnapshot {
  atMs: number | null;
  pedestal: PedestalSnapshot;
}

/** The pedestal on program track, moved in servo steps along the UTC of the station's clock. */
export class DishMount {
  readonly pedestal: Pedestal;
  /** UTC the pedestal has reached. Null before the first prediction. */
  private atMs: number | null = null;
  /** After a restore the dish is where it was, and drives to the target from there. */
  private isResumed = false;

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

  /** Follows the prediction up to now. */
  update(predict: (utcMs: number) => Direction, servo: Pick<PedestalInput, 'hasSupply' | 'beamwidthDeg' | 'patternLossDb'>): void {
    const utcMs = this.ctx.clock.nowMs();
    const gapMs = this.atMs === null ? Infinity : utcMs - this.atMs;
    if (Math.abs(gapMs) > MAX_FOLLOW_MS) {
      if (this.isResumed) this.restartClock();
      else this.putOnTarget(predict(utcMs));
      this.atMs = utcMs;
    }
    this.isResumed = false;
    // A time slightly behind waits for the clock to catch up.
    while (this.atMs! < utcMs) {
      const frameMs = Math.min(SERVO_STEP_MS, utcMs - this.atMs!);
      this.atMs! += frameMs;
      this.pedestal.update({ ...servo, prediction: predict(this.atMs!), frameMs });
    }
  }

  /** Only a dish that was able to follow is moved. One that is off, or that somebody parked, stays. */
  private putOnTarget({ azDeg, elDeg }: Direction): void {
    const { state, stepTrack } = this.pedestal;
    if (!(this.pedestal.isLivePowered && state.isOperational && !state.isAcuFaulted && state.trackingMode === 'program-track')) return;
    const el = Math.max(0, elDeg);
    this.pedestal.restore({
      state: { ...state, azimuthDeg: azDeg, elevationDeg: el, targetAzimuthDeg: azDeg, targetElevationDeg: el, isSlewing: false, isLocked: false, isBeaconLocked: false },
      stepTrack: stepTrack.snapshot(),
    });
  }

  /** The pedestal would take the time the station was off as time to slew. */
  private restartClock(): void {
    const { memory, ...saved } = this.pedestal.snapshot();
    this.pedestal.restore({ ...saved, memory: { ...memory, lastRunMs: null, lastUtcMs: null } });
  }

  snapshot(): DishMountSnapshot {
    return { atMs: this.atMs, pedestal: this.pedestal.snapshot() };
  }

  restore(saved: DishMountSnapshot): void {
    this.atMs = saved.atMs;
    this.pedestal.restore(saved.pedestal);
    this.isResumed = saved.atMs !== null;
  }
}
