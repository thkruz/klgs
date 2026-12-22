/**
 * Share of a slant path that one rain cell fills at this instant, for `rainPathFactor`. `groundKm` is the slant length
 * projected on the ground.
 *
 * An authored simulation model, not a published method. It is adapted from ITU-R P.530-12 section 2.4.1 eqs (32)-(33),
 * the terrestrial distance factor `r = 1/(1 + d/d0)`, `d0 = 35 exp(-0.015 R0.01)` with R0.01 capped at 100 mm/h, for
 * long-term statistics at 0.01 % of time (later P.530 revisions replace it). Departures: R is the instantaneous rate,
 * not R0.01, and is not capped; the factor is applied to a slant path's ground projection; the result is one rain
 * cell's attenuation. By its owner's decision it stays out of rftk, which offers only the published statistical methods.
 */
export function authoredRainCellFactor(groundKm: number, rainRateMmH: number): number {
  return 1 / (1 + groundKm / (35 * Math.exp(-0.015 * rainRateMmH)));
}
