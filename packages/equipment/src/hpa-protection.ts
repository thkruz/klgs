// Output limit and high power trip of an amplifier: the rules, without the amplifier.
import { dbToLinearPower, linearPowerToDb } from './db';
import type { dBm, RfCarrier } from './units';

export type HpaTripCause = 'level-control-off' | 'input-overdrive' | 'drive-above-control-range' | 'level-control-fault';

export interface HpaTrip {
  levelDbm: dBm;
  causes: HpaTripCause[];
}

export interface HpaLimiterMemory {
  /** Fault: level control ignores the limit. */
  isFailed: boolean;
  /** This limiting episode has been reported. */
  isReported: boolean;
}

export interface HpaTripMemory {
  latched: HpaTrip | null;
  /** Run time counted over the trip level. */
  overMs: number;
  /** Readings in a row over the trip level. */
  readings: number;
  /** Run time of the last detector reading. */
  lastRunMs: number | null;
}

const LIMIT_TOLERANCE_DB = 0.05;
const TRIP_TIME_MS = 200;
const TRIP_READINGS = 3;
/** Sums of 1/60 s steps fall just short of whole milliseconds. */
const TIME_TOLERANCE_MS = 1e-6;

/** The back-off that holds the output at the limit, or null when the operator's back-off stays under it. */
export function limitedBackOffDb(limitDbm: number, p1dbDbm: number, backOffDb: number): number | null {
  return p1dbDbm - backOffDb > limitDbm + LIMIT_TOLERANCE_DB ? p1dbDbm - limitDbm : null;
}

/** Power sum of the carriers, dBm (-Infinity with none). */
export function totalPowerDbm(carriers: readonly RfCarrier[]): number {
  const mw = carriers.reduce((sum, c) => sum + dbToLinearPower(c.power), 0);
  return mw > 0 ? linearPowerToDb(mw) : Number.NEGATIVE_INFINITY;
}

export function clearTripCounters(memory: HpaTripMemory): void {
  memory.overMs = 0;
  memory.readings = 0;
}

/** Counts one detector reading. True when the output has been over the level long enough to trip. */
export function countTripReading(memory: HpaTripMemory, levelDbm: number, tripDbm: number, elapsedMs: number): boolean {
  if (!(levelDbm > tripDbm)) {
    clearTripCounters(memory);
    return false;
  }
  if (memory.readings > 0) memory.overMs += elapsedMs;
  memory.readings += 1;
  return memory.overMs >= TRIP_TIME_MS - TIME_TOLERANCE_MS && memory.readings >= TRIP_READINGS;
}

export function tripCauses(at: {
  isAlcEnabled: boolean;
  isAlcAtLimit: boolean;
  inputDbm: number;
  inputLimitDbm?: number;
}): HpaTripCause[] {
  const causes: HpaTripCause[] = [];
  if (!at.isAlcEnabled) causes.push('level-control-off');
  if (at.inputLimitDbm !== undefined && at.inputDbm > at.inputLimitDbm) causes.push('input-overdrive');
  if (causes.length === 0) causes.push(at.isAlcAtLimit ? 'drive-above-control-range' : 'level-control-fault');
  return causes;
}
