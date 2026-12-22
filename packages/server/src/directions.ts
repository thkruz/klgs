import { calcGmst, ecef2eci, EpochUTC, J2000, lla2ecef, SunBody, Vector3D } from 'ootk';
import type { OrbitDirections } from '@klgs/mission/api';

type V3 = [number, number, number];
/** A reported position: mission time, geodetic latitude and longitude, altitude. */
export interface PositionSample { utcMs: number; latDeg: number; lonDeg: number; altKm: number }

/** Two samples farther apart than this may be more than half an orbit apart, so they no longer say which way the craft flies. */
const MAX_APART_MS = 40 * 60_000;
/** The position is carried on along the orbit for at most this long after the last sample. */
const MAX_AHEAD_MS = 20 * 60_000;

const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const scale = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
const unit = (a: V3) => scale(a, 1 / Math.hypot(...a));

/**
 * Mission time of a packet stamped [packetUtcMs]. A schedule runs the craft's orbit on its own clock, which may start at
 * another time and run faster; [hk] says how far that clock was at the craft's time [hk.utcMs]. Without a schedule it is the stamp.
 * Null when the craft follows a schedule that the ground does not know.
 */
export function missionTimeMs(packetUtcMs: number, hk: { utcMs: number; missionElapsedS: number } | null, schedule: { startUtcMs: number; rate: number } | null): number | null {
  if (!schedule) return hk && hk.missionElapsedS > 0 ? null : packetUtcMs;
  return hk ? schedule.startUtcMs + hk.missionElapsedS * 1000 + (packetUtcMs - hk.utcMs) * schedule.rate : null;
}

/** Position in the inertial frame of date (TEME), the frame of an inertial attitude quaternion. */
function inertial(s: PositionSample): V3 {
  const p = ecef2eci(lla2ecef({ lat: s.latDeg, lon: s.lonDeg, alt: s.altKm } as never), calcGmst(new Date(s.utcMs)).gmst) as unknown as { x: number; y: number; z: number };
  return [p.x, p.y, p.z];
}

function toSun(utcMs: number, r: V3): V3 {
  const date = new Date(utcMs);
  const s = new J2000(EpochUTC.fromDateTime(date), SunBody.getInstance().eci(date), new Vector3D(0, 0, 0) as never).toTEME().position;
  return unit([s.x - r[0], s.y - r[1], s.z - r[2]]);
}

/**
 * Directions to the center of the Earth, to the Sun and of flight at mission time [atMs], as the ground works them out from
 * position telemetry. Two samples give the plane and the speed of the orbit; with these the position is carried on to [atMs],
 * because positions arrive less often than the attitude they are shown with. One sample gives no direction of flight.
 */
export function orbitDirections(last: PositionSample, before: PositionSample | null, atMs: number): OrbitDirections {
  const r2 = inertial(last); const apart = before ? last.utcMs - before.utcMs : 0;
  if (before && apart > 0 && apart <= MAX_APART_MS) {
    const r1 = inertial(before); const n = cross(r1, r2); const angle = Math.atan2(Math.hypot(...n), dot(r1, r2));
    if (angle > 1e-5) {
      const up = unit(r2); const along = unit(cross(n, r2));
      const ahead = atMs - last.utcMs; const turn = Math.abs(ahead) <= MAX_AHEAD_MS ? (angle * ahead) / apart : 0;
      const c = Math.cos(turn); const s = Math.sin(turn);
      const now: V3 = [0, 1, 2].map((i) => up[i] * c + along[i] * s) as V3;
      return {
        nadir: scale(now, -1), sun: toSun(atMs, scale(now, Math.hypot(...r2))),
        inTrack: [0, 1, 2].map((i) => along[i] * c - up[i] * s) as V3,
      };
    }
  }
  return { nadir: scale(unit(r2), -1), sun: toSun(last.utcMs, r2), inTrack: null };
}
