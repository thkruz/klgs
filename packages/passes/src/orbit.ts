import { GroundStation, Satellite, SunStatus } from 'ootk';

export interface Station {
  name: string;
  latDeg: number;
  lonDeg: number;
  /** metres above the ellipsoid */
  altM: number;
  maskDeg: number;
}
/** Default ground station: NASA Wallops Island, Virginia, a public site. Pass another Station to plan for a different one. */
export const DEFAULT_STATION: Station = { name: 'Wallops Island, VA', latDeg: 37.94, lonDeg: -75.46, altM: 10, maskDeg: 5 };
/**
 * A second public site as an example of a network: NASA White Sands Complex, New Mexico. Position from the NASA Goddard
 * ILRS site page of its White Sands station (https://ilrs.gsfc.nasa.gov/network/stations/inactive/LLCD_general.html),
 * rounded. The elevation mask is assumed to be that of the first site.
 */
export const WHITE_SANDS_STATION: Station = { name: 'White Sands, NM', latDeg: 32.54, lonDeg: -106.61, altM: 1440, maskDeg: 5 };

export type SunState = 'umbra' | 'penumbra' | 'sunlit';
export const SUN_CODE: Record<SunState, 0 | 1 | 2> = { umbra: 0, penumbra: 1, sunlit: 2 };

export interface LookAngles {
  elDeg: number;
  azDeg: number;
  rangeKm: number;
  contact: boolean;
}

export class OrbitModel {
  readonly sat: Satellite;
  readonly station: GroundStation;
  constructor(public readonly tle: [string, string], public readonly stationCfg: Station = DEFAULT_STATION) {
    this.sat = new Satellite({ tle1: tle[0] as never, tle2: tle[1] as never, name: 'KLSAT-1' });
    // ootk wants kilometres for altitude (SignalRange observerFromLocation does the same conversion).
    this.station = new GroundStation({
      name: stationCfg.name, lat: stationCfg.latDeg as never, lon: stationCfg.lonDeg as never, alt: (stationCfg.altM / 1000) as never,
    });
  }

  look(utcMs: number): LookAngles {
    const rae = this.sat.toRae(this.station, new Date(utcMs));
    if (!rae) throw new Error(`no look angles at ${new Date(utcMs).toISOString()}`);
    const elDeg = rae.el as number;
    return { elDeg, azDeg: rae.az as number, rangeKm: rae.rng as number, contact: elDeg >= this.stationCfg.maskDeg };
  }

  /** Throws when ootk reports UNKNOWN: an unknown sun state is invalid, never sunlit. */
  sun(utcMs: number): SunState {
    const s = this.sat.getSunStatus(new Date(utcMs));
    if (s === SunStatus.SUN) return 'sunlit';
    if (s === SunStatus.PENUMBRAL) return 'penumbra';
    if (s === SunStatus.UMBRAL) return 'umbra';
    throw new Error(`sun status unknown at ${new Date(utcMs).toISOString()}`);
  }

  geodetic(utcMs: number): { latDeg: number; lonDeg: number; altKm: number } {
    const g = this.sat.toGeodetic(new Date(utcMs));
    return { latDeg: g.latDeg, lonDeg: g.lonDeg, altKm: g.alt as number };
  }

  /** Sub-satellite point, altitude and inertial speed (km/s) from the same ootk propagation as passes and eclipses. */
  position(utcMs: number): { latDeg: number; lonDeg: number; altKm: number; speedKmS: number } {
    const g = this.geodetic(utcMs);
    const v = this.sat.eci(new Date(utcMs))!.velocity as { x: number; y: number; z: number };
    return { ...g, speedKmS: Math.hypot(v.x, v.y, v.z) };
  }
}
