// RF formulas that rftk does not have yet. Everything else comes from rftk.

/** Gain of a wide-beam element with a cos^n power pattern through -3 dB at half of `beamwidthDeg`, never under the floor. Not in rftk. */
export function cosinePatternGainDbi(p: { peakGainDbi: number; offAxisDeg: number; beamwidthDeg: number; floorGainDbi: number }): number {
  const cos = Math.cos((p.offAxisDeg * Math.PI) / 180);
  if (cos <= 0) return p.floorGainDbi;
  const n = Math.log(0.5) / Math.log(Math.cos((p.beamwidthDeg * Math.PI) / 360));
  return Math.max(p.floorGainDbi, p.peakGainDbi + 10 * n * Math.log10(cos));
}
