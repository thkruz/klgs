import { S_BAND_LEO_3M7 } from '@klgs/equipment';
import { authoredRainCellFactor } from '@klgs/rf-environment';
import type { GasLoss } from '@klgs/rf-environment';
import { P676_MIN_GHZ, gasSlantAttenuation } from 'ootk';
import type { Degrees, Hertz } from 'ootk';
import type { GroundStationConfig } from './ground-station';
import { DEFAULT_SITE_POWER } from './site-power';

/**
 * Clear-sky gas loss from ITU-R P.676-13 Annex 1 in the global mean reference atmosphere, for a station at sea level.
 * It comes from ootk because rftk has the same method without its spectral lines, which the caller must supply. Below
 * 1 GHz, where the method ends, no gas is charged.
 */
const gasLossDb: GasLoss = (frequencyHz, elevationDeg) =>
  frequencyHz < P676_MIN_GHZ * 1e9 ? 0 : gasSlantAttenuation(frequencyHz as Hertz, elevationDeg as Degrees);

/**
 * A 3.7 m S-band station for low orbits. It models no real equipment. Its values are assumed, except where a source is
 * named here.
 *
 * - A 3.7 m dish with S-band receive and transmit and circular polarization is a class that is sold. This one covers
 *   2200-2300 MHz down and 2025-2120 MHz up:
 *   https://www.kongsberg.com/globalassets/kongsberg/1.-what-we-do/3.-space/4.-space-ground-systems/antennas/meos-ttc/ksgs-qa-25067-meos-antenna-s-x-product-sheet-v1.0.pdf
 *   It sends with a 100 W amplifier. The 10 W here is an assumption for a small station with a lower uplink power.
 * - 2025-2110 MHz (Earth to space) and 2200-2290 MHz (space to Earth), the dish's bands and the converter's filter, are
 *   allocated to space operation:
 *   https://www.ntia.gov/files/ntia/publications/compendium/2025.00-2110.00_01MAY15.pdf
 *   https://www.ntia.gov/files/ntia/publications/compendium/2200.00-2290.00_01MAY15.pdf
 * - The other values of the dish (efficiency, losses, surface, pointing, noise) are assumed where it is defined, in
 *   `@klgs/equipment`.
 */
export const S_BAND_LEO_STATION: Readonly<GroundStationConfig> = Object.freeze({
  name: '3.7 m S-band LEO',
  dish: S_BAND_LEO_3M7,
  pedestal: { polType: 'circular' },
  // 4000 - 2245 = 1755 MHz, inside the LNB's IF passband. Assumed: the LO suits the modeled LNB, and 55 dB is a round
  // gain that keeps the level after it usable.
  receive: { loMHz: 4000, lnbGainDb: 55, polarization: 'RHCP' },
  // 1025 to 1110 MHz from the modem. The amplifier gives 40.5 dBm; behind the 0.5 dB of the dish's feed that is 10 W.
  // Assumed: the modem level, converter LO, gains, compression points and back-off are chosen to give that power.
  transmit: {
    polarization: 'RHCP', modemDbm: -20,
    buc: { loMHz: 1000, filterHz: [2025e6, 2110e6], gainDb: 25, saturationDbm: 15 },
    hpa: { type: 'sspa', p1dbDbm: 45.5, smallSignalGainDb: 50, backOffDb: 5 },
  },
  // Assumed, all of them: the draws of the loads and of what stays on (the frequency reference and the control
  // computers), in watts. Only the parts of the sum count: with everything on the battery lasts `batteryRunMs`.
  sitePower: {
    ...DEFAULT_SITE_POWER,
    baseDraw: 300,
    loads: [
      { name: 'Transmitter', draw: 250, feeds: ['buc', 'hpa'] },
      { name: 'Receiver', draw: 50, feeds: ['lnb'] },
      { name: 'Dish drive', draw: 400, feeds: ['pedestal'] },
      { name: 'Building services', draw: 1000 },
    ],
  },
  // Assumed: a rain height of 4 km for middle latitudes in summer. ITU-R P.839 gives a yearly mean from a map of the
  // 0 degree isotherm, not one summer value. 1 degree is the floor of the path calculation, chosen so that a pass is
  // modeled almost to the horizon; it is not the tracking mask of a site.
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
