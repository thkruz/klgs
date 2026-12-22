import { calcGmst, dopplerFactor, ecef2eci, eci2rae, Earth, lla2ecef } from 'ootk';
import type { CraftState } from './radio';

type V3 = [number, number, number];
const obj = (v: readonly number[]) => ({ x: v[0], y: v[1], z: v[2] }) as never;
const DEG = 180 / Math.PI;
const angleDeg = (a: V3, b: V3) => {
  const c = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  return Math.atan2(Math.hypot(...c), a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) * DEG;
};
/** Turn a vector by a unit quaternion x y z w. */
export function rotate(q: readonly number[], v: V3): V3 {
  const [x, y, z, w] = q; const cx = y * v[2] - z * v[1]; const cy = z * v[0] - x * v[2]; const cz = x * v[1] - y * v[0];
  return [v[0] + 2 * (w * cx + y * cz - z * cy), v[1] + 2 * (w * cy + z * cx - x * cz), v[2] + 2 * (w * cz + x * cy - y * cx)];
}

export interface Site { latDeg: number; lonDeg: number; altM: number }
export interface Pointing { azDeg: number; elDeg: number }

/** Angle on the sky between two directions seen from the station. */
export function separationDeg(a: Pointing, b: Pointing): number {
  const dir = (p: Pointing): V3 => [Math.cos(p.elDeg / DEG) * Math.sin(p.azDeg / DEG), Math.cos(p.elDeg / DEG) * Math.cos(p.azDeg / DEG), Math.sin(p.elDeg / DEG)];
  return angleDeg(dir(a), dir(b));
}

/** Move a state on by `dtS` mission seconds: Earth's central pull to second order, attitude held. For the short gap between two messages. */
export function advance(s: CraftState, dtS: number): CraftState {
  const k = -Earth.mu / Math.hypot(...s.rKm) ** 3;
  return {
    ...s, utcMs: s.utcMs + dtS * 1000,
    rKm: s.rKm.map((r, i) => r + s.vKmS[i] * dtS + (k * r * dtS * dtS) / 2) as V3,
    vKmS: s.vKmS.map((v, i) => v + k * s.rKm[i] * dtS) as V3,
  };
}

export interface LinkGeometry {
  azDeg: number; elDeg: number; rangeKm: number;
  /** Received frequency over sent frequency. */
  dopplerFactor: number;
  /** Direction from the craft to the station in body axes, unit length. */
  toStationBody: V3;
}

export function geometry(s: CraftState, site: Site): LinkGeometry {
  const date = new Date(s.utcMs);
  const lla = { lat: site.latDeg, lon: site.lonDeg, alt: site.altM / 1000 } as never;
  const look = eci2rae(date, obj(s.rKm), lla);
  const at = ecef2eci(lla2ecef(lla), calcGmst(date).gmst) as unknown as { x: number; y: number; z: number };
  const d: V3 = [at.x - s.rKm[0], at.y - s.rKm[1], at.z - s.rKm[2]]; const n = Math.hypot(...d);
  const [x, y, z, w] = s.q;
  return {
    azDeg: look.az, elDeg: look.el, rangeKm: look.rng,
    dopplerFactor: dopplerFactor(at as never, obj(s.rKm), obj(s.vKmS)),
    toStationBody: rotate([-x, -y, -z, w], [d[0] / n, d[1] / n, d[2] / n]),
  };
}

export const offAxisDeg = angleDeg;
