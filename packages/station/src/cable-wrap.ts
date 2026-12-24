/**
 * Cable wrap: which turn of the azimuth travel a pass is tracked on, decided before the pass, so the pedestal does not
 * reach the end of its travel and go back a turn while the spacecraft is up.
 */
import { normalizeAzimuth, shortestPathAzimuth } from '@klgs/equipment';
import type { Direction } from '@klgs/equipment';

/** Step of the search for a rise or a set, ms. Assumed: a shorter pass may be missed, and is then tracked unplanned. */
const SEARCH_STEP_MS = 30_000;
/** How far ahead the next rise is looked for, ms. Assumed. */
const LOOK_AHEAD_MS = 24 * 3_600_000;
/** A target that is up for longer than this is taken as one that does not set, and nothing is planned. Assumed. */
const MAX_PASS_MS = 2 * 3_600_000;
/** Longest step between two points of a path, ms. Assumed. */
const PATH_STEP_MS = 10_000;
/** The step is halved while the azimuth moves more than this in it, so the unwrap is not ambiguous. Assumed. */
const PATH_AZ_STEP_DEG = 20;
/** Shortest step of a path, ms: straight overhead the azimuth jumps, whatever the step. Assumed. */
const MIN_PATH_STEP_MS = 100;

export type Predict = (utcMs: number) => Direction;

export type TurnPlan =
  /** `turnDeg`, full turns, added to the unwrapped path keeps all of it inside the travel. */
  | { fits: true; turnDeg: number }
  | { fits: false; reason: string };

/** The azimuths of a path as the dish would turn through them: from 0 to 360 at the start, then without a step at north. */
export function unwrapAzimuth(azimuthsDeg: readonly number[]): number[] {
  const unwrapped: number[] = [];
  for (const az of azimuthsDeg) unwrapped.push(unwrapped.length === 0 ? normalizeAzimuth(az) : shortestPathAzimuth(unwrapped.at(-1)!, az));
  return unwrapped;
}

/**
 * The turn on which the whole path of one pass fits in the azimuth travel. Of several, the one that starts nearest to
 * the present azimuth of the dish. The path is in time order, and close enough that no step of it is half a turn.
 */
export function planAzimuthTurn(path: readonly Direction[], travelDeg: readonly [number, number], presentAzDeg: number): TurnPlan {
  const azimuths = unwrapAzimuth(path.map((p) => p.azDeg));
  if (azimuths.length === 0) return { fits: true, turnDeg: 0 };
  const low = Math.min(...azimuths), high = Math.max(...azimuths);
  const [min, max] = travelDeg;
  const first = Math.ceil((min - low) / 360), last = Math.floor((max - high) / 360);
  if (first > last) {
    return { fits: false, reason: `the pass turns through ${Math.round(high - low)} deg of azimuth, and no turn of it fits in the travel from ${min} to ${max} deg` };
  }
  const nearest = Math.round((presentAzDeg - azimuths[0]!) / 360);
  // No -0.
  return { fits: true, turnDeg: 360 * Math.max(first, Math.min(last, nearest)) || 0 };
}

export interface PathPoint extends Direction {
  utcMs: number;
}

/** The horizon crossing between two times with the target up at only one of them, to 1 s. */
function crossing(predict: Predict, beforeMs: number, afterMs: number): { beforeMs: number; afterMs: number } {
  const isUpBefore = predict(beforeMs).elDeg > 0;
  while (afterMs - beforeMs > 1000) {
    const middle = (beforeMs + afterMs) / 2;
    if (predict(middle).elDeg > 0 === isUpBefore) beforeMs = middle;
    else afterMs = middle;
  }
  return { beforeMs, afterMs };
}

/** When a target that is up at `fromMs` sets. Null: not within the longest pass. */
export function findSet(predict: Predict, fromMs: number): number | null {
  for (let t = fromMs + SEARCH_STEP_MS; t <= fromMs + MAX_PASS_MS; t += SEARCH_STEP_MS) {
    if (predict(t).elDeg <= 0) return t;
  }
  return null;
}

/** When a target that is down at `fromMs` next rises, to 1 s. Null: not within the look-ahead. */
export function findRise(predict: Predict, fromMs: number): number | null {
  for (let t = fromMs + SEARCH_STEP_MS; t <= fromMs + LOOK_AHEAD_MS; t += SEARCH_STEP_MS) {
    if (predict(t).elDeg <= 0) continue;
    return crossing(predict, t - SEARCH_STEP_MS, t).afterMs;
  }
  return null;
}

/** When a search that found no rise is made again. */
export const noRiseUntil = (fromMs: number): number => fromMs + LOOK_AHEAD_MS;

/** The path from `fromMs` to the set, azimuth unwrapped. Null: the target stays up. */
export function passPath(predict: Predict, fromMs: number): PathPoint[] | null {
  const start = predict(fromMs);
  const path: PathPoint[] = [{ utcMs: fromMs, azDeg: normalizeAzimuth(start.azDeg), elDeg: start.elDeg }];
  let last = path[0]!;
  while (last.utcMs - fromMs < MAX_PASS_MS) {
    let stepMs = PATH_STEP_MS;
    let next = predict(last.utcMs + stepMs);
    while (stepMs > MIN_PATH_STEP_MS && Math.abs(shortestPathAzimuth(last.azDeg, next.azDeg) - last.azDeg) > PATH_AZ_STEP_DEG) {
      stepMs /= 2;
      next = predict(last.utcMs + stepMs);
    }
    if (next.elDeg <= 0 && last.elDeg > 0) {
      // The path ends with the last azimuth above the horizon: what follows does not have to fit.
      const { beforeMs, afterMs } = crossing(predict, last.utcMs, last.utcMs + stepMs);
      path.push({ utcMs: afterMs, azDeg: shortestPathAzimuth(last.azDeg, predict(beforeMs).azDeg), elDeg: predict(afterMs).elDeg });
      return path;
    }
    last = { utcMs: last.utcMs + stepMs, azDeg: shortestPathAzimuth(last.azDeg, next.azDeg), elDeg: next.elDeg };
    path.push(last);
    if (next.elDeg <= 0) return path;
  }
  return null;
}

/** Unwrapped azimuth of a path at a time, held at its ends. */
export function pathAzimuthAt(path: readonly PathPoint[], utcMs: number): number {
  let low = 0, high = path.length - 1;
  if (utcMs <= path[low]!.utcMs) return path[low]!.azDeg;
  if (utcMs >= path[high]!.utcMs) return path[high]!.azDeg;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (path[middle]!.utcMs <= utcMs) low = middle;
    else high = middle;
  }
  const a = path[low]!, b = path[high]!;
  return a.azDeg + ((b.azDeg - a.azDeg) * (utcMs - a.utcMs)) / (b.utcMs - a.utcMs);
}
