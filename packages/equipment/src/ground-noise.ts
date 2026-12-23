/**
 * The share of an antenna's pattern that sees the ground.
 *
 * The pattern is summed in rings around boresight. The part of a ring below the horizon sees the ground, at one
 * temperature, and the rest sees the sky. The horizon is flat and has no obstacles. The ground reflects nothing.
 */

/**
 * Rings in the sum: those in front are narrow at boresight, those behind are 0.9 degrees wide. One edge is exactly at 90
 * degrees, the horizon of a dish at the zenith. A ring across it would count as all ground or all sky.
 */
const FRONT_RINGS = 300;
const BACK_RINGS = 100;
const RINGS = FRONT_RINGS + BACK_RINGS;
const edgeDeg = (i: number) => (i <= FRONT_RINGS ? 90 * (i / FRONT_RINGS) ** 3 : 90 + (90 * (i - FRONT_RINGS)) / BACK_RINGS);

/** A pattern as rings around boresight. It depends on the antenna and the frequency, not on where the antenna points. */
export interface PatternRings {
  cos: Float64Array;
  sin: Float64Array;
  /** Part of all the power that arrives in each ring. The sum is 1. */
  share: Float64Array;
}

export function patternRings(gainDbi: (offAxisDeg: number) => number): PatternRings {
  const rings = { cos: new Float64Array(RINGS), sin: new Float64Array(RINGS), share: new Float64Array(RINGS) };
  let total = 0;
  for (let i = 0; i < RINGS; i++) {
    const middleDeg = (edgeDeg(i) + edgeDeg(i + 1)) / 2;
    const angle = (middleDeg * Math.PI) / 180;
    rings.cos[i] = Math.cos(angle);
    rings.sin[i] = Math.sin(angle);
    rings.share[i] = 10 ** (gainDbi(middleDeg) / 10) * rings.sin[i] * (edgeDeg(i + 1) - edgeDeg(i));
    total += rings.share[i];
  }
  for (let i = 0; i < RINGS; i++) rings.share[i] /= total;
  return rings;
}

/** Part of the pattern below the horizon with boresight at an elevation, 0 to 1. */
export function groundFraction(rings: PatternRings, elevationDeg: number): number {
  const elevation = (elevationDeg * Math.PI) / 180;
  const sinEl = Math.sin(elevation);
  const cosEl = Math.cos(elevation);
  let fraction = 0;
  for (let i = 0; i < RINGS; i++) {
    // A point of the ring at an angle a from the top is below the horizon when cos a < -edge.
    const edge = (sinEl * rings.cos[i]) / (cosEl * rings.sin[i]);
    fraction += rings.share[i] * (1 - Math.acos(Math.max(-1, Math.min(1, -edge))) / Math.PI);
  }
  return fraction;
}
