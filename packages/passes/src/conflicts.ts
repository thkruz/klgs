/** A pass of one spacecraft over a site, in UTC. */
export interface SpacecraftPass { aosMs: number; losMs: number; maxElevationDeg: number }

/** Two passes over one site that one dish cannot both follow to the end. */
export interface PassConflict {
  /** The time in which both spacecraft are above the mask, UTC. */
  fromMs: number;
  toMs: number;
  /** The one that rises first is first. */
  passes: [{ craft: string } & SpacecraftPass, { craft: string } & SpacecraftPass];
}

/**
 * The passes of several spacecraft over one site that overlap, earliest first. Passes that are over at `afterMs` do not
 * count. The time that the dish needs to turn from one spacecraft to the next is not part of it.
 */
export function passConflicts(crafts: readonly { craft: string; passes: readonly SpacecraftPass[] }[], afterMs = -Infinity): PassConflict[] {
  const all = crafts.flatMap(({ craft, passes }) => passes.map(({ aosMs, losMs, maxElevationDeg }) => ({ craft, aosMs, losMs, maxElevationDeg })))
    .sort((a, b) => a.aosMs - b.aosMs);
  const found: PassConflict[] = [];
  all.forEach((a, i) => {
    for (const b of all.slice(i + 1)) {
      if (b.aosMs >= a.losMs) break;
      const toMs = Math.min(a.losMs, b.losMs);
      if (a.craft !== b.craft && toMs > afterMs) found.push({ fromMs: b.aosMs, toMs, passes: [a, b] });
    }
  });
  return found.sort((a, b) => a.fromMs - b.fromMs);
}
