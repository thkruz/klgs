/**
 * Loss on one path between a station and a source: free space, gas, rain and whatever else the host names. The free
 * space, specific rain attenuation and slant length formulas are rftk's. Gas loss and the rain path factor are the
 * host's. Antenna gain, pattern, pointing, polarization, feed loss and ice are the antenna's and never charged here.
 */
import type { Direction } from '@klgs/equipment';
import { freeSpacePathLossDb, rainSlantPathLengthKmP618, specificRainAttenuationP838 } from 'rftk';

/** Below this the rain loss is taken as 0 dB: P.838-3 starts here. */
const RAIN_MIN_FREQUENCY_HZ = 1e9;
/** The P.618 slant path method ends here. */
const RAIN_MAX_FREQUENCY_HZ = 55e9;
/** P.838 tilt of circular polarization, degrees. */
const CIRCULAR_TILT_DEG = 45;

/** Gas loss, dB. The host brings the table. Out of range throws; it never returns a guess. */
export type GasLoss = (frequencyHz: number, elevationDeg: number) => number;

/**
 * Share of the whole slant length that rain at this instant fills, 0 to 1: the loss is the specific attenuation times
 * the slant length times this. `groundKm` is the slant length projected on the ground. rftk has no formula for one rain
 * cell at an instantaneous rate, so the host chooses the model.
 */
export type RainPathFactor = (groundKm: number, rainRateMmH: number) => number;

export interface PathModel {
  gasLossDb: GasLoss;
  rainPathFactor: RainPathFactor;
  /** Rain height above the station, km. */
  rainHeightKm: number;
  /** Gas, rain and noise are evaluated no lower than this, degrees. */
  minElevationDeg: number;
}

export interface PathGeometry {
  /** A surface path has free space and extra loss only. */
  kind: 'space' | 'surface';
  direction: Direction;
  rangeKm: number;
  /** Loss not modeled here, dB. Never gas, rain, pointing or polarization. */
  extraLossDb?: number;
}

export interface PathLoss {
  freeSpaceDb: number;
  gasDb: number;
  rainDb: number;
  extraDb: number;
  totalDb: number;
}

/**
 * P.838 polarization tilt of a carrier, degrees from horizontal. `rotationDeg` is the skew of a linear carrier from the
 * station's horizontal. A carrier with no polarization gets `otherwiseDeg`.
 */
export function rainTiltDeg(polarization: null | 'H' | 'V' | 'LHCP' | 'RHCP', rotationDeg = 0, otherwiseDeg = CIRCULAR_TILT_DEG): number {
  if (polarization === 'H') return rotationDeg;
  if (polarization === 'V') return 90 + rotationDeg;
  return polarization === null ? otherwiseDeg : CIRCULAR_TILT_DEG;
}

/** Rain loss on a slant path at `elevationDeg`, dB. 0 with no rain, at or below the horizon, and below 1 GHz. */
export function rainLossDb(model: PathModel, frequencyHz: number, elevationDeg: number, rainRateMmH: number, tiltDeg = CIRCULAR_TILT_DEG): number {
  if (!(rainRateMmH > 0) || !(elevationDeg > 0)) return 0;
  if (frequencyHz > RAIN_MAX_FREQUENCY_HZ) throw new RangeError(`rain loss is defined to 55 GHz, got ${frequencyHz / 1e9} GHz`);
  if (frequencyHz > 0 && frequencyHz < RAIN_MIN_FREQUENCY_HZ) return 0;
  const specificDbPerKm = specificRainAttenuationP838({ frequencyGHz: frequencyHz / 1e9, rainRateMmPerH: rainRateMmH, elevationDeg, tiltDeg });
  const slantKm = rainSlantPathLengthKmP618({ rainHeightAboveStationKm: model.rainHeightKm, elevationDeg });
  return specificDbPerKm * slantKm * model.rainPathFactor(slantKm * Math.cos((elevationDeg * Math.PI) / 180), rainRateMmH);
}

/** Loss of a path at one emitted frequency. */
export function pathLoss(model: PathModel, path: PathGeometry, frequencyHz: number, rainRateMmH: number, tiltDeg?: number): PathLoss {
  const freeSpaceDb = freeSpacePathLossDb({ distanceM: path.rangeKm * 1000, frequencyHz });
  let gasDb = 0;
  let rainDb = 0;
  if (path.kind === 'space') {
    const elevationDeg = Math.max(model.minElevationDeg, path.direction.elDeg);
    gasDb = model.gasLossDb(frequencyHz, elevationDeg);
    rainDb = rainLossDb(model, frequencyHz, elevationDeg, rainRateMmH, tiltDeg);
  }
  const extraDb = path.extraLossDb ?? 0;
  return { freeSpaceDb, gasDb, rainDb, extraDb, totalDb: freeSpaceDb + gasDb + rainDb + extraDb };
}
