/**
 * Loss on one path between a station and a source: free space, gas, rain and whatever else the host names. The free
 * space, specific rain attenuation and slant length formulas are rftk's. Gas loss and the rain path factor are the
 * host's. Antenna gain, pattern, pointing, polarization, feed loss and ice are the antenna's and never charged here.
 */
import type { Direction } from '@klgs/equipment';
import { crossPolarizationDiscriminationP618, freeSpacePathLossDb, P618_XPD_ELEVATION_RANGE_DEG, P618_XPD_FREQUENCY_RANGE_GHZ, rainSlantPathLengthKmP618, specificRainAttenuationP838 } from 'rftk';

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

/** The lower edge of extended C-band. The scaling rule is printed from 4 GHz up; between the two it is carried on (assumed). */
const RAIN_XPD_MIN_FREQUENCY_HZ = 3.4e9;

export interface RainXpdInput {
  frequencyHz: number;
  elevationDeg: number;
  /** Polarization tilt from horizontal, degrees; 45 for circular (`rainTiltDeg`). */
  tiltDeg: number;
  /** Rain attenuation of the wanted polarization on this path at a frequency, dB. Below 6 GHz it is asked at 6 GHz. */
  rainAttenuationDb: (frequencyHz: number) => number;
}

/**
 * Cross-polar discrimination that rain leaves a carrier, dB: ITU-R P.618-14 section 4.1, equation 76, and below 6 GHz the
 * value of 6 GHz scaled with equation 79. Section 4.2 takes this value as the mean for a given attenuation, which is how
 * it is used here for the rain of the moment. Raindrops are taken to fall without a spread of their canting angle, which gives the
 * lowest value, and the ice term is left out because it depends on a share of time. Above 60 degrees of elevation the
 * value of 60 degrees holds. Undefined without rain, below 3.4 GHz and above 55 GHz.
 */
export function rainXpdDb({ frequencyHz, elevationDeg, tiltDeg, rainAttenuationDb }: RainXpdInput): number | undefined {
  const [minGHz, maxGHz] = P618_XPD_FREQUENCY_RANGE_GHZ, minHz = minGHz * 1e9;
  if (!(elevationDeg > 0) || !(frequencyHz >= RAIN_XPD_MIN_FREQUENCY_HZ) || frequencyHz > maxGHz * 1e9) return undefined;
  const methodHz = Math.max(frequencyHz, minHz), attenuationDb = rainAttenuationDb(methodHz);
  if (!(attenuationDb > 0)) return undefined;
  const { xpdRainDb } = crossPolarizationDiscriminationP618({
    rainAttenuationDb: attenuationDb, frequencyGHz: methodHz / 1e9, elevationDeg: Math.min(elevationDeg, P618_XPD_ELEVATION_RANGE_DEG[1]), tiltDeg,
    // The share of time enters only the ice term, which is not used.
    percent: 1, cantingSigmaDeg: 0,
  });
  return Math.max(0, xpdRainDb - 20 * Math.log10(frequencyHz / methodHz));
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
