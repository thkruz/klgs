/** Most ranges the craft takes in one GET_IMAGE (PROTOCOL.md). */
export const MAX_IMAGE_RANGES = 32;

/** [first chunk, number of chunks] */
export type ChunkRange = [number, number];

/**
 * The chunks still missing, as ranges for GET_IMAGE. Null when there is nothing to save by asking for a part: no chunk has
 * arrived, or none is missing. When the gaps outnumber `max`, the last range covers all the remaining ones.
 */
export function missingRanges(have: ReadonlyMap<number, unknown>, count: number, max = MAX_IMAGE_RANGES): ChunkRange[] | null {
  if (have.size === 0) return null;
  const out: ChunkRange[] = [];
  for (let i = 0; i < count; i++) {
    if (have.has(i)) continue;
    const last = out[out.length - 1];
    if (last && (last[0] + last[1] === i || out.length === max)) last[1] = i - last[0] + 1;
    else out.push([i, 1]);
  }
  return out.length ? out : null;
}
