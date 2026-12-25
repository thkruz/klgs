/** From [fromMs] on the clock of the packets, mission time = missionMs + (time - fromMs) * rate. Null: the craft runs no schedule. */
export interface ClockPart { fromMs: number; missionMs: number | null; rate: number }

/** A smaller difference is rounding: housekeeping has whole seconds. In seconds of the packet clock. */
const JUMP_S = 3;
/** How much sooner than its schedule went out a mission clock can seem to have begun: whole seconds and delays. */
const START_SLACK_MS = 2000;
/** So long after its schedule went out, a mission clock of 0 is not the first second. */
const STARTED_MS = 10_000;

/** The schedule a craft had when it sent a packet. */
export interface ClockSchedule { sentAtMs: number; startUtcMs: number; rate: number }

/**
 * Ties the time stamps of the packets to mission time. Mission time starts at the start of the schedule and runs `rate` times as fast. A new
 * schedule or a restart of the craft moves it, and it can go back, so packets are kept by their own stamps and this says what they mean.
 */
export class MissionClock {
  readonly parts: ClockPart[] = [];
  private sentAtMs: number | null = null;

  /** One live housekeeping packet, and the last schedule. A mission clock of 0 says that the craft runs none. */
  read(utcMs: number, missionElapsedS: number, schedule: ClockSchedule | null, receivedAtMs: number): void {
    if (!schedule) return;
    const last = this.parts.at(-1);
    if (!(missionElapsedS > 0)) {
      if (last && last.missionMs !== null && (this.sentAtMs === schedule.sentAtMs || receivedAtMs - schedule.sentAtMs > STARTED_MS)) this.add({ fromMs: utcMs, missionMs: null, rate: 1 });
      return;
    }
    const rate = schedule.rate > 0 ? schedule.rate : 1, runMs = missionElapsedS * 1000 / rate;
    if (this.sentAtMs !== schedule.sentAtMs) {
      // A clock that began before the schedule went out is that of the schedule before, in a packet that was on its way.
      if (receivedAtMs - runMs < schedule.sentAtMs - Math.max(START_SLACK_MS, runMs / 1000)) return;
      this.sentAtMs = schedule.sentAtMs;
      // From its start, not from this packet: what the craft recorded out of contact comes later.
      this.add({ fromMs: Math.round(utcMs - runMs), missionMs: schedule.startUtcMs, rate });
      return;
    }
    const missionMs = schedule.startUtcMs + missionElapsedS * 1000;
    if (last && last.missionMs !== null && Math.abs(last.missionMs + (utcMs - last.fromMs) * rate - missionMs) <= JUMP_S * 1000 * Math.max(1, rate)) return;
    this.add({ fromMs: utcMs, missionMs, rate });
  }

  /** The newest part counts for each time from its start on, also when the clock of the craft went back. */
  private add(part: ClockPart): void {
    while (this.parts.length && this.parts.at(-1)!.fromMs >= part.fromMs) this.parts.pop();
    this.parts.push(part);
  }

  /** Null without a schedule. */
  at(utcMs: number): number | null {
    const p = this.parts.findLast((x) => x.fromMs <= utcMs);
    return p && p.missionMs !== null ? p.missionMs + (utcMs - p.fromMs) * p.rate : null;
  }
}
