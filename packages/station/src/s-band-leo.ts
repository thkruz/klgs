import { S_BAND_LEO_3M7 } from '@klgs/equipment';
import { authoredRainCellFactor } from '@klgs/rf-environment';
import type { GasLoss } from '@klgs/rf-environment';
import { P676_MIN_GHZ, gasSlantAttenuation } from 'ootk';
import type { Degrees, Hertz } from 'ootk';
import type { GroundStationConfig } from './ground-station';

/**
 * Clear-sky gas loss from ITU-R P.676-13 Annex 1 in the global mean reference atmosphere, for a station at sea level.
 * It comes from ootk because rftk has the same method without its spectral lines, which the caller must supply. Below
 * 1 GHz, where the method ends, no gas is charged.
 */
const gasLossDb: GasLoss = (frequencyHz, elevationDeg) =>
  frequencyHz < P676_MIN_GHZ * 1e9 ? 0 : gasSlantAttenuation(frequencyHz as Hertz, elevationDeg as Degrees);

/** A 3.7 m S-band station for low orbits. Its values are assumed; none comes from real equipment. */
export const S_BAND_LEO_STATION: Readonly<GroundStationConfig> = Object.freeze({
  name: '3.7 m S-band LEO',
  dish: S_BAND_LEO_3M7,
  pedestal: { polType: 'circular' },
  // 4000 - 2245 = 1755 MHz, inside the LNB's IF passband.
  receive: { loMHz: 4000, lnbGainDb: 55, polarization: 'RHCP' },
  transmit: { powerAtFeedW: 10 },
  // The rain height is a typical value for middle latitudes in summer.
  path: { gasLossDb, rainPathFactor: authoredRainCellFactor, rainHeightKm: 4, minElevationDeg: 1 },
} satisfies GroundStationConfig);
