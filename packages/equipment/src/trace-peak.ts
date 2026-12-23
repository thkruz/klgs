/** Peak search on a spectrum trace. */

/**
 * Points less than this far below the top count as one flat top, so a noisy wide carrier reads at its center and not
 * at its noisiest point, dB.
 */
export const PEAK_PLATEAU_DB = 0.5;

export interface PeakPlateau {
  /** The point to read. For `findPeakPlateau` the center of the run, left of center when the run is even. */
  bin: number;
  /** The highest level, dBm. For `plateauAt` the level at `bin`. */
  maxDbm: number;
  /** First and last point of the run within `PEAK_PLATEAU_DB` of `maxDbm`. */
  start: number;
  end: number;
}

/** The highest part of the first `length` points of a trace. Null when no point is finite. */
export function findPeakPlateau(data: ArrayLike<number>, length: number = data.length): PeakPlateau | null {
  const n = Math.min(length, data.length);
  let best = -1;
  for (let x = 0; x < n; x++) {
    if (Number.isFinite(data[x]) && (best < 0 || data[x] > data[best])) best = x;
  }
  if (best < 0) return null;
  const { start, end } = runAround(data, n, best);
  return { bin: start + Math.floor((end - start) / 2), maxDbm: data[best], start, end };
}

/** The run around a point that a marker is fixed to. A point without a finite level is a run of one. */
export function plateauAt(data: ArrayLike<number>, length: number, bin: number): PeakPlateau {
  const n = Math.min(length, data.length);
  const maxDbm = data[bin];
  if (bin < 0 || bin >= n || !Number.isFinite(maxDbm)) return { bin, maxDbm, start: bin, end: bin };
  return { bin, maxDbm, ...runAround(data, n, bin) };
}

function runAround(data: ArrayLike<number>, n: number, bin: number): { start: number; end: number } {
  const floorDbm = data[bin] - PEAK_PLATEAU_DB;
  let start = bin;
  while (start > 0 && data[start - 1] > floorDbm) start--;
  let end = bin;
  while (end + 1 < n && data[end + 1] > floorDbm) end++;
  return { start, end };
}
