/** Fictional satellite. Not a real object; catalog number and designator are placeholders. */

function checksum(line: string): number {
  let sum = 0;
  for (const ch of line.slice(0, 68)) {
    if (ch >= '0' && ch <= '9') sum += Number(ch);
    else if (ch === '-') sum += 1;
  }
  return sum % 10;
}

export interface TleElements {
  epochYear2: number;
  epochDay: number;
  inclinationDeg: number;
  raanDeg: number;
  eccentricity: number;
  argPerigeeDeg: number;
  meanAnomalyDeg: number;
  meanMotionRevPerDay: number;
}

export function buildTle(e: TleElements): [string, string] {
  const l1 = `1 99001U 26001A   ${String(e.epochYear2).padStart(2, '0')}${e.epochDay.toFixed(8).padStart(12, '0')}  .00000000  00000-0  00000-0 0  999`;
  const ecc = Math.round(e.eccentricity * 1e7).toString().padStart(7, '0');
  const l2 = `2 99001 ${e.inclinationDeg.toFixed(4).padStart(8)} ${e.raanDeg.toFixed(4).padStart(8)} ${ecc} ${e.argPerigeeDeg
    .toFixed(4).padStart(8)} ${e.meanAnomalyDeg.toFixed(4).padStart(8)} ${e.meanMotionRevPerDay.toFixed(8).padStart(11)}    1`;
  return [l1.slice(0, 68) + checksum(l1), l2.slice(0, 68) + checksum(l2)];
}

/**
 * Epoch 2026-12-19 00:00 UTC (day 353), about 480 km, 51.6 degrees. The simulated craft flies an orbit without drag, so these
 * elements have none (B* 0), and the mean motion is fitted to that orbit: 2 km along the track after 90 days, 15 km after a year.
 * With drag or a round mean motion the dish points past the craft within weeks of the epoch.
 */
export const KLSAT_ELEMENTS: TleElements = {
  epochYear2: 26, epochDay: 353.0, inclinationDeg: 51.6, raanDeg: 20, eccentricity: 0.0001,
  argPerigeeDeg: 90, meanAnomalyDeg: 0, meanMotionRevPerDay: 15.19995049,
};
export const KLSAT_TLE: [string, string] = buildTle(KLSAT_ELEMENTS);
