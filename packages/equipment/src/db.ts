import { dbToPowerRatio, powerRatioToDb } from 'rftk';

// rftk rejects NaN and negative ratios. A running device model must carry on, so those cases pass through here.

/** dBm to mW, or dB to a ratio. NaN stays NaN and -Infinity gives 0. */
export function dbToLinearPower(levelDb: number): number {
  return Number.isNaN(levelDb) ? Number.NaN : dbToPowerRatio(levelDb);
}

/** mW to dBm, or a ratio to dB. 0 gives -Infinity, and a negative or NaN input gives NaN. */
export function linearPowerToDb(ratio: number): number {
  if (ratio >= 0 && Number.isFinite(ratio)) return powerRatioToDb(ratio);
  return ratio === Number.POSITIVE_INFINITY ? ratio : Number.NaN;
}
