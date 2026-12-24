import { Pedestal, shortestPathAzimuth } from '@klgs/equipment';
import type { Direction, EquipmentContext, PedestalConfig, PedestalInput, PedestalSnapshot, PredictedDirection } from '@klgs/equipment';
import { findRise, findSet, noRiseUntil, passPath, pathAzimuthAt, planAzimuthTurn } from './cable-wrap';
import type { PathPoint, Predict } from './cable-wrap';
import type { StationEquipmentView } from './types';

/** What the pedestal follows, in its own words. */
const TARGET = 'craft';
/** Longest step of the servo, ms. */
const SERVO_STEP_MS = 500;
/** Over a longer gap, or back in time, a dish that tracks is put on the prediction: it was tracking while nobody asked. */
const MAX_FOLLOW_MS = 10_000;
/** Of a longer gap, the time that any other dish is driven for. Assumed: enough to reach any position. */
const MAX_DRIVE_MS = 600_000;
/** A dish on its way back from stow is on the track again when both axes are this close. Assumed: well inside the beam. */
const BACK_ON_TRACK_DEG = 1;
/** The dish starts to its turn this long before it could need it: the whole travel at the slew rate, and this. Assumed. */
const TURN_MARGIN_MS = 60_000;
/** The next pass will not be tracked: no turn of it fits in the azimuth travel. */
const PASS_BEYOND_TRAVEL = 'pedestal.pass-beyond-travel';

/** What is planned for the time up to `losMs`: the next pass, or the rest of the one under way. */
interface PassPlan {
  madeMs: number;
  /** The prediction at two times, now and in the middle of the pass, to see that the plan is for the prediction of today. */
  madeFor: { utcMs: number; azDeg: number; elDeg: number }[];
  aosMs: number;
  losMs: number;
  /** Null: nothing to plan, the track is as without a plan. */
  path: PathPoint[] | null;
  isRefused: boolean;
  /** Chosen when the dish starts to its turn, and kept until the set. */
  turnDeg: number | null;
}

export interface DishMountSnapshot {
  atMs: number | null;
  pedestal: PedestalSnapshot;
  /** The control unit is broken. Not in a file from before it could break. */
  isFaulted?: boolean;
  /** The dish was sent back to track and is not there yet. Not in a file from before that was kept. */
  isLeavingStow?: boolean;
  /** A pass under way that the dish does not track, so a restart does not start it in the middle. */
  refusedPass?: { aosMs: number; losMs: number };
}

/** The pedestal on program track, moved in servo steps along the UTC of the station's clock. */
export class DishMount {
  readonly pedestal: Pedestal;
  /** UTC the pedestal has reached. Null before the first prediction. */
  private atMs: number | null = null;
  /** After a restore the dish is where it was, and drives to the target from there. */
  private isResumed = false;
  private isLeavingStow = false;
  /** Nothing has moved the dish yet, so its first prediction finds it on the track. */
  private isAtStart = true;
  /** The control unit is broken: the dish stays where its last command puts it, and takes no other. */
  isFaulted = false;
  /** Not saved: it is made again from the prediction. */
  private plan: PassPlan | null = null;
  private refused: { aosMs: number; losMs: number } | null = null;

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
    this.isAtStart = false;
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
    const conditions: string[] = this.pedestal.conditions().map((c) => c.code);
    if (this.pedestal.isLivePowered && this.plan?.isRefused && (this.atMs ?? 0) < this.plan.losMs) conditions.push(PASS_BEYOND_TRAVEL);
    return { mode, ...this.boresight, moving: isSlewing, conditions };
  }

  /** Drives the dish up to now: to its stow position, or along the prediction. Without one a track holds. */
  update(predict: ((utcMs: number) => Direction) | null, servo: Pick<PedestalInput, 'hasSupply' | 'beamwidthDeg' | 'patternLossDb'>): void {
    const utcMs = this.ctx.clock.nowMs();
    const gapMs = this.atMs === null ? Infinity : utcMs - this.atMs;
    if (predict) this.checkPlan(predict);
    else this.plan = null;
    const aim = (atMs: number) => (predict ? this.aim(predict, atMs) : null);
    if (this.isResumed) {
      if (Math.abs(gapMs) > MAX_FOLLOW_MS) { this.restartClock(); this.atMs = utcMs; }
      this.isResumed = false;
    } else if (this.isAtStart || Math.abs(gapMs) > MAX_FOLLOW_MS) {
      if (predict && servo.hasSupply !== false && this.putOnTarget(aim(utcMs))) this.atMs = utcMs;
      else if (Math.abs(gapMs) > MAX_FOLLOW_MS) {
        // Not on a track: it goes on from where it is, so a lost supply stops it and a stow gets there.
        const fromMs = Number.isFinite(gapMs) && gapMs > 0 ? Math.max(this.atMs!, utcMs - MAX_DRIVE_MS) : utcMs - SERVO_STEP_MS;
        if (fromMs !== this.atMs) this.restartClock();
        this.atMs = fromMs;
      }
    }
    if (predict) this.isAtStart = false;
    // Without a prediction there is no track to come back to: the dish holds and is not on its way.
    else if (this.pedestal.state.trackingMode === 'program-track') this.isLeavingStow = false;
    // A time slightly behind waits for the clock to catch up.
    while (this.atMs! < utcMs) {
      const frameMs = Math.min(SERVO_STEP_MS, utcMs - this.atMs!);
      this.atMs! += frameMs;
      const prediction = aim(this.atMs!);
      this.pedestal.update({ ...servo, isAcuFaulted: this.isFaulted, prediction, frameMs });
      if (prediction) this.arrive();
    }
  }

  /** A plan made for another prediction is dropped. */
  private checkPlan(predict: Predict): void {
    if (!this.plan) return;
    const isSame = this.plan.madeFor.every(({ utcMs, azDeg, elDeg }) => {
      const now = predict(utcMs);
      return now.azDeg === azDeg && now.elDeg === elDeg;
    });
    if (!isSame) this.plan = null;
  }

  /**
   * The prediction as the pedestal is to follow it: on the planned turn from shortly before the rise to the set. Null:
   * the pass is refused and the dish holds.
   */
  private aim(predict: Predict, utcMs: number): PredictedDirection | null {
    const direction = predict(utcMs);
    const travel = this.pedestal.azTravelDeg;
    if (!travel) return direction;
    if (!this.plan || utcMs < this.plan.madeMs || utcMs >= this.plan.losMs) this.plan = this.madeFrom(predict, utcMs, this.planFrom(predict, utcMs, direction, travel));
    const { plan } = this;
    const leadMs = ((travel[1] - travel[0]) / this.pedestal.maxRateDegS) * 1000 + TURN_MARGIN_MS;
    if (utcMs < plan.aosMs - leadMs) return direction;
    if (plan.isRefused) {
      if (utcMs >= plan.aosMs) this.refused = { aosMs: plan.aosMs, losMs: plan.losMs };
      return null;
    }
    if (!plan.path) return direction;
    if (plan.turnDeg === null) {
      // The turn is the one nearest to where the dish is when it can start to it.
      if (!this.canOperate || this.pedestal.state.trackingMode !== 'program-track') return direction;
      // In the middle of the pass the dish goes to where the craft is now, not to where it rose.
      const passedDeg = pathAzimuthAt(plan.path, utcMs) - plan.path[0]!.azDeg;
      const turn = planAzimuthTurn(plan.path, travel, this.pedestal.state.azimuthDeg - passedDeg);
      if (!turn.fits) return direction;
      plan.turnDeg = turn.turnDeg;
    }
    const nearAzDeg = pathAzimuthAt(plan.path, utcMs) + plan.turnDeg;
    const azDeg = shortestPathAzimuth(nearAzDeg, direction.azDeg);
    // Before the rise the target can be past the end on this turn: the dish waits where the pass starts.
    if (utcMs < plan.aosMs && (azDeg < travel[0] || azDeg > travel[1])) return { ...direction, azDeg: nearAzDeg, nearAzDeg };
    return { ...direction, nearAzDeg };
  }

  private madeFrom(predict: Predict, utcMs: number, plan: Omit<PassPlan, 'madeFor'>): PassPlan {
    const probes = [utcMs, (plan.aosMs + plan.losMs) / 2];
    return { ...plan, madeFor: probes.map((at) => ({ utcMs: at, azDeg: predict(at).azDeg, elDeg: predict(at).elDeg })) };
  }

  private planFrom(predict: Predict, utcMs: number, direction: Direction, travel: [number, number]): Omit<PassPlan, 'madeFor'> {
    const made = { madeMs: utcMs, path: null, isRefused: false, turnDeg: null };
    if (direction.elDeg <= 0) {
      const aosMs = findRise(predict, utcMs);
      if (aosMs === null) return { ...made, aosMs: noRiseUntil(utcMs), losMs: noRiseUntil(utcMs) };
      const path = passPath(predict, aosMs);
      if (!path) return { ...made, aosMs, losMs: aosMs };
      return { ...made, aosMs, losMs: path.at(-1)!.utcMs, path, isRefused: !planAzimuthTurn(path, travel, 0).fits };
    }
    const refused = this.stillRefused(predict, utcMs, travel);
    if (refused) return { ...made, ...refused, isRefused: true };
    // In the middle of a pass. A dish that is on the target stays on its turn: to change it now loses the signal now.
    const path = this.isOnTarget(direction) ? null : passPath(predict, utcMs);
    if (path && planAzimuthTurn(path, travel, 0).fits) return { ...made, aosMs: utcMs, losMs: path.at(-1)!.utcMs, path };
    return { ...made, aosMs: utcMs, losMs: findSet(predict, utcMs) ?? noRiseUntil(utcMs) };
  }

  /** The refused pass that is under way, if this prediction still has it and it still fits on no turn. */
  private stillRefused(predict: Predict, utcMs: number, travel: [number, number]): { aosMs: number; losMs: number } | null {
    const { refused } = this;
    if (!refused || utcMs < refused.aosMs || utcMs >= refused.losMs) return null;
    const aosMs = predict(refused.aosMs).elDeg > 0 ? refused.aosMs : findRise(predict, refused.aosMs) ?? refused.aosMs;
    const path = passPath(predict, aosMs);
    return path && !planAzimuthTurn(path, travel, 0).fits ? { aosMs, losMs: path.at(-1)!.utcMs } : null;
  }

  private isOnTarget({ azDeg, elDeg }: Direction): boolean {
    const { azimuthDeg, elevationDeg, trackingMode } = this.pedestal.state;
    if (trackingMode !== 'program-track' || this.isAtStart) return false;
    return Math.max(Math.abs(shortestPathAzimuth(azimuthDeg, azDeg) - azimuthDeg), Math.abs(elDeg - elevationDeg)) <= BACK_ON_TRACK_DEG;
  }

  /** Ends the return from stow when the dish has reached where the track commands it. */
  private arrive(): void {
    const { azimuthDeg, targetAzimuthDeg, elevationDeg, targetElevationDeg, trackingMode } = this.pedestal.state;
    if (trackingMode !== 'program-track' || !this.canOperate) return;
    if (Math.max(Math.abs(targetAzimuthDeg - azimuthDeg), Math.abs(targetElevationDeg - elevationDeg)) <= BACK_ON_TRACK_DEG) this.isLeavingStow = false;
  }

  /** Only a dish that was able to follow is moved. False: it is off, parked, or on its way back from stow. */
  private putOnTarget(target: PredictedDirection | null): boolean {
    const { state, stepTrack } = this.pedestal;
    if (!target || !(this.canOperate && !state.isAcuFaulted && state.trackingMode === 'program-track') || this.isLeavingStow) return false;
    const { elDeg, nearAzDeg } = target;
    const azDeg = nearAzDeg === undefined ? target.azDeg : shortestPathAzimuth(nearAzDeg, target.azDeg);
    const el = Math.max(0, elDeg);
    this.pedestal.restore({
      state: { ...state, azimuthDeg: azDeg, elevationDeg: el, targetAzimuthDeg: azDeg, targetElevationDeg: el, isSlewing: false, isLocked: false, isBeaconLocked: false },
      stepTrack: stepTrack.snapshot(),
    });
    return true;
  }

  /** The clock was set to another time: the dish drives on from where it is, as after a restore. */
  clockChanged(): void {
    this.isResumed = true;
    this.plan = null;
  }

  /** The pedestal would take the time the station was off as time to slew. */
  private restartClock(): void {
    const { memory, ...saved } = this.pedestal.snapshot();
    this.pedestal.restore({ ...saved, memory: { ...memory, lastRunMs: null, lastUtcMs: null } });
  }

  snapshot(): DishMountSnapshot {
    const { atMs, refused } = this;
    const isUnderWay = refused !== null && atMs !== null && atMs >= refused.aosMs && atMs < refused.losMs;
    return { atMs, pedestal: this.pedestal.snapshot(), isFaulted: this.isFaulted, isLeavingStow: this.isLeavingStow, ...(isUnderWay ? { refusedPass: { ...refused } } : {}) };
  }

  restore(saved: DishMountSnapshot): void {
    this.atMs = saved.atMs;
    this.pedestal.restore(saved.pedestal);
    this.isResumed = saved.atMs !== null;
    this.isAtStart = saved.atMs === null;
    this.isFaulted = saved.isFaulted ?? false;
    this.isLeavingStow = saved.isLeavingStow ?? false;
    this.refused = saved.refusedPass ? { ...saved.refusedPass } : null;
    this.plan = null;
  }
}
