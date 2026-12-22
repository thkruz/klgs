/**
 * Ice on one antenna's feed. One per antenna: the host writes `lossDb` to `Antenna.state.iceAccumulationDb`. The host
 * also decides what the weather loads onto the feed and how fast the heater melts it. Time comes from the run clock, so
 * ice holds while the clock does.
 *
 * - Heater off with a load: the loss rises toward `maxDb` as an exponential with `timeConstantS`.
 * - Heater on without a load: the loss falls by `meltDbPerS`.
 * - Heater on with a load: a storm that outpaces the heater. The unheated slope, `(maxDb - loss) / timeConstantS`, and
 *   the melt both act. A host whose heater keeps the feed clear passes no load.
 * - Heater off without a load: the ice stays. There is no natural melt.
 *
 * Two behaviors of the authored model are kept:
 * - A load whose `maxDb` is below the loss already on the feed brings the loss down to that `maxDb` at once.
 * - With both load and heater, each step is a straight-line (Euler) step clamped to 0..`maxDb`, so the result depends
 *   on the step size. A step longer than the time constant overshoots the balance of `maxDb - meltDbPerS * timeConstantS`.
 */
import type { EquipmentContext } from '@klgs/equipment';

/** What an unheated feed gathers in the present weather. */
export interface IceLoad {
  /** Loss of the fully iced feed, dB. */
  maxDb: number;
  /** Time to reach 63 % of `maxDb` from a clean feed, s. */
  timeConstantS: number;
}

export interface FeedIceInput {
  /** Null: nothing builds up. */
  load: IceLoad | null;
  isHeaterOn: boolean;
  /** Rate at which the heater melts, dB/s. */
  meltDbPerS: number;
}

export interface FeedIceSaved {
  lossDb: number;
  /** Run clock of the last step. Absent, as in an authored starting state: now. */
  lastRunMs?: number;
}

export class FeedIce {
  /** Loss of the ice on the feed, dB. */
  lossDb = 0;
  private lastRunMs: number;

  constructor(
    private readonly ctx: EquipmentContext,
    saved?: FeedIceSaved,
  ) {
    this.lastRunMs = ctx.clock.runMs();
    if (saved) this.restore(saved);
  }

  /** Once per step, or once for a skipped span of run time. The input holds over the whole span. */
  update({ load, isHeaterOn, meltDbPerS }: FeedIceInput): void {
    const now = this.ctx.clock.runMs();
    const dtS = (now - this.lastRunMs) / 1000;
    this.lastRunMs = now;
    if (!(dtS > 0)) return;

    if (!load) {
      if (isHeaterOn) this.lossDb = Math.max(0, this.lossDb - meltDbPerS * dtS);
    } else if (isHeaterOn) {
      const slopeDbPerS = (load.maxDb - this.lossDb) / load.timeConstantS - meltDbPerS;
      this.lossDb = Math.min(load.maxDb, Math.max(0, this.lossDb + slopeDbPerS * dtS));
    } else {
      this.lossDb = load.maxDb - (load.maxDb - Math.min(load.maxDb, this.lossDb)) * Math.exp(-dtS / load.timeConstantS);
    }
  }

  snapshot(): FeedIceSaved {
    return { lossDb: this.lossDb, lastRunMs: this.lastRunMs };
  }

  restore({ lossDb, lastRunMs }: FeedIceSaved): void {
    this.lossDb = lossDb;
    this.lastRunMs = lastRunMs ?? this.ctx.clock.runMs();
  }
}
