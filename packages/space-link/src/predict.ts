import { geometry } from './geometry';
import type { Site } from './geometry';
import { linkState } from './link';
import { DEFAULT_GROUND_RADIO } from './radio';
import type { CraftRadio } from './radio';

type V3 = [number, number, number];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: V3): V3 => { const n = Math.hypot(...a); return [a[0] / n, a[1] / n, a[2] / n]; };

/** The body axes that point down and toward the direction of flight. */
export interface NadirAxes { nadirAxis: V3; forwardAxis: V3 }

/**
 * NADIR of the KLSAT protocol: "the camera looks straight down, with the flight direction at the top of its picture".
 * The camera axes are those of the published KLSAT-2 spacecraft profile. A hello declares none.
 */
export const KLSAT_NADIR: Readonly<NadirAxes> = Object.freeze({ nadirAxis: [0, -1, 0] as V3, forwardAxis: [0, 0, 1] as V3 });

/** Turns a direction in inertial axes into the body axes of a craft that points to nadir. */
export function nadirBody(state: { rKm: V3; vKmS: V3 }, d: V3, axes: Readonly<NadirAxes> = KLSAT_NADIR): V3 {
  const down = unit([-state.rKm[0], -state.rKm[1], -state.rKm[2]]);
  const along = dot(state.vKmS, down);
  const forward = unit([state.vKmS[0] - along * down[0], state.vKmS[1] - along * down[1], state.vKmS[2] - along * down[2]]);
  const side = cross(down, forward);
  const bodySide = cross(axes.nadirAxis, axes.forwardAxis);
  return axes.nadirAxis.map((n, i) => dot(d, down) * n + dot(d, forward) * axes.forwardAxis[i] + dot(d, side) * bodySide[i]) as V3;
}

/** Where the ground expects a craft that points to nadir, and the gain of its best antenna toward the station. */
export function nadirLook(craft: CraftRadio, site: Site, state: { utcMs: number; rKm: V3; vKmS: V3 }, axes: Readonly<NadirAxes> = KLSAT_NADIR) {
  // With no turn of the body, the direction to the station comes out in inertial axes.
  const g = geometry({ ...state, rate: 1, linkMode: 'MISSION', transmitting: true, q: [0, 0, 0, 1] }, site);
  const inBody = { ...g, toStationBody: nadirBody(state, g.toStationBody, axes) };
  // Only the antenna choice is used; the budgets of the plain dish are not.
  const { antenna } = linkState(craft, DEFAULT_GROUND_RADIO, inBody, inBody);
  return { azDeg: g.azDeg, elDeg: g.elDeg, rangeKm: g.rangeKm, craftGainDbi: antenna.gainDbi };
}
