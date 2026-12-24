/** One spacecraft in view of one site, or a part of that time, in UTC. */
export interface Contact { craft: string; site: string; startMs: number; endMs: number }

export interface StationConflict<C extends Contact = Contact> {
  site: string;
  /** The one that starts first. */
  first: C;
  second: C;
  /** Seconds between the contacts; negative when they overlap. */
  gapS: number;
}

export const byStart = (a: { startMs: number }, b: { startMs: number }): number => a.startMs - b.startMs;

/**
 * Pairs of contacts with different spacecraft at one site that overlap, or that leave less than the setup time between
 * them. Ordered by the first contact of a pair, then by the second.
 */
export function stationConflicts<C extends Contact>(contacts: readonly C[], setupS = 0): StationConflict<C>[] {
  const found: StationConflict<C>[] = [], sorted = [...contacts].sort(byStart);
  sorted.forEach((first, i) => {
    for (const second of sorted.slice(i + 1)) {
      if (second.startMs >= first.endMs + setupS * 1000) break;
      if (second.site === first.site && second.craft !== first.craft) found.push({ site: first.site, first, second, gapS: Math.round((second.startMs - first.endMs) / 1000) });
    }
  });
  return found;
}

/** A pass of one spacecraft over a site, in UTC. */
export interface SpacecraftPass { aosMs: number; losMs: number; maxElevationDeg: number }

/** Two passes over one site that one dish cannot both follow to the end. */
export interface PassConflict {
  /** The time in which both spacecraft are above the mask, UTC. A setup time makes it longer: the dish is not free until it has passed. */
  fromMs: number;
  toMs: number;
  /** The one that rises first is first. */
  passes: [{ craft: string } & SpacecraftPass, { craft: string } & SpacecraftPass];
}

/**
 * The passes of several spacecraft over one site that overlap, earliest first. Passes that are over at `afterMs` do not
 * count. The time that the dish needs to turn from one spacecraft to the next counts only if it is given as `setupS`.
 */
export function passConflicts(crafts: readonly { craft: string; passes: readonly SpacecraftPass[] }[], afterMs = -Infinity, setupS = 0): PassConflict[] {
  const contacts = crafts.flatMap(({ craft, passes }) => passes.map((p) => ({ craft, site: '', startMs: p.aosMs, endMs: p.losMs, maxElevationDeg: p.maxElevationDeg })));
  const pass = (c: (typeof contacts)[number]) => ({ craft: c.craft, aosMs: c.startMs, losMs: c.endMs, maxElevationDeg: c.maxElevationDeg });
  return stationConflicts(contacts, setupS)
    .map(({ first, second }): PassConflict => ({ fromMs: second.startMs, toMs: Math.min(first.endMs + setupS * 1000, second.endMs), passes: [pass(first), pass(second)] }))
    .filter((c) => c.toMs > afterMs)
    .sort((a, b) => a.fromMs - b.fromMs);
}
