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
  // 1025 to 1110 MHz from the modem. The amplifier gives 40.5 dBm; behind the 0.5 dB of the dish's feed that is 10 W.
  transmit: {
    polarization: 'RHCP', modemDbm: -20,
    buc: { loMHz: 1000, filterHz: [2025e6, 2110e6], gainDb: 25, saturationDbm: 15 },
    hpa: { type: 'sspa', p1dbDbm: 45.5, smallSignalGainDb: 50, backOffDb: 5 },
  },
  // The rain height is a typical value for middle latitudes in summer.
  path: {
    gasLossDb, rainPathFactor: authoredRainCellFactor, rainHeightKm: 4, minElevationDeg: 1,
    // Humid summer air and a fresh wind across the path: authored values, not a site survey.
    fading: { stationId: 's-band-leo', antenna: S_BAND_LEO_3M7, nWet: 60, windSpeedMS: 10 },
  },
} satisfies GroundStationConfig);

/** The same station in air that does not move: every link value repeats. For comparisons and tests. */
export function withoutFading(config: Readonly<GroundStationConfig>): GroundStationConfig {
  const { fading: _fading, ...path } = config.path;
  return { ...config, path };
}
