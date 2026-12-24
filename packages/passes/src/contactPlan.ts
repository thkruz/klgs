import { byStart, stationConflicts } from './conflicts';
import type { Contact, StationConflict } from './conflicts';

export interface CoverageRow {
  craft: string;
  sites: string[];
  /** Passes over the sites, counted per site. */
  contacts: number;
  /** Time with at least one site in view, in seconds; simultaneous passes count once. */
  contactS: number;
  /** Longest time with no site in view, including the time before the first and after the last contact. */
  gapStartMs: number;
  gapEndMs: number;
}

export interface ContactPlanInputs {
  /** Time a station needs between contacts with different spacecraft, in seconds. */
  setupGapS: number;
  /** Net data rate in Mbit/s; 0 when volumes are not wanted. */
  rateMbps: number;
  /** Data each spacecraft needs in the planned time, in decimal MB. A spacecraft without an entry has no limit. */
  needMb: Map<string, number>;
  /** Contacts shorter than this are not scheduled, in seconds. One second is the least: a smaller value counts as 1. */
  minContactS: number;
}

export interface CraftPlan {
  craft: string;
  scheduledS: number;
  /** Upper bound: all contact time of the spacecraft, before station conflicts. */
  availableS: number;
  needMb: number | null;
  scheduledMb: number;
  availableMb: number;
  shortfallMb: number | null;
}

export interface ContactPlan {
  conflicts: StationConflict[];
  schedule: Contact[];
  crafts: CraftPlan[];
}

/** Above this many sites the pairs would bury the table. */
const MAX_SITES_FOR_PAIRS = 5;
const BITS_PER_BYTE = 8;


/** Decimal megabytes moved in the given seconds at a net rate in Mbit/s. */
export const volumeMb = (contactS: number, rateMbps: number): number => (contactS * rateMbps) / BITS_PER_BYTE;

const union = (contacts: Contact[]): Array<{ startMs: number; endMs: number }> => {
  const merged: Array<{ startMs: number; endMs: number }> = [];

  for (const { startMs, endMs } of [...contacts].sort(byStart)) {
    const last = merged.at(-1);

    if (last && startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, endMs);
    } else {
      merged.push({ startMs, endMs });
    }
  }

  return merged;
};

/** Time in contact, not rounded; simultaneous contacts count once. */
const unionSeconds = (contacts: Contact[]): number => union(contacts).reduce((sum, c) => sum + c.endMs - c.startMs, 0) / 1000;

/** Each site alone, each pair, and all sites, without repeating a group. */
const siteGroups = (sites: string[]): string[][] => {
  const groups = sites.map((site) => [site]);

  if (sites.length > 2 && sites.length <= MAX_SITES_FOR_PAIRS) {
    sites.forEach((a, i) => {
      for (const b of sites.slice(i + 1)) {
        groups.push([a, b]);
      }
    });
  }
  if (sites.length > 1) {
    groups.push([...sites]);
  }

  return groups;
};

/** Contact time and longest gap per spacecraft for each group of sites, inside the window: contacts are cut at its ends. A spacecraft that is never in view has one gap: the window. */
export const computeCoverage = (contacts: Contact[], crafts: string[], sites: string[], window: { startMs: number; endMs: number }): CoverageRow[] =>
  crafts.flatMap((craft) =>
    siteGroups(sites).map((group) => {
      const own = contacts
        .filter((c) => c.craft === craft && group.includes(c.site) && c.endMs > window.startMs && c.startMs < window.endMs)
        .map((c) => ({ ...c, startMs: Math.max(c.startMs, window.startMs), endMs: Math.min(c.endMs, window.endMs) }));
      const covered = union(own);
      let gapStartMs = window.startMs;
      let gapEndMs = window.startMs;
      let from = window.startMs;

      for (const next of [...covered.map((c) => [c.startMs, c.endMs]), [window.endMs, window.endMs]]) {
        if (next[0] - from > gapEndMs - gapStartMs) {
          gapStartMs = from;
          gapEndMs = next[0];
        }
        from = next[1];
      }

      return { craft, sites: group, contacts: own.length, contactS: Math.round(unionSeconds(own)), gapStartMs, gapEndMs };
    })
  );

/** The parts of a contact left once the busy times are taken out. */
const freeParts = (contact: Contact, busy: Array<{ startMs: number; endMs: number }>): Contact[] => {
  let parts = [contact];

  for (const b of busy) {
    parts = parts.flatMap((p) => {
      if (b.endMs <= p.startMs || b.startMs >= p.endMs) {
        return [p];
      }

      return [
        { ...p, endMs: Math.min(p.endMs, b.startMs) },
        { ...p, startMs: Math.max(p.startMs, b.endMs) },
      ].filter((q) => q.endMs > q.startMs);
    });
  }

  return parts;
};

/** Milliseconds in which other spacecraft could use this station during the contact and its setup gaps. */
const contestedMs = (part: Contact, contacts: Contact[], gapMs: number): number =>
  contacts
    .filter((c) => c.site === part.site && c.craft !== part.craft)
    .reduce((sum, c) => sum + Math.max(0, Math.min(c.endMs, part.endMs + gapMs) - Math.max(c.startMs, part.startMs - gapMs)), 0);

/** How a schedule is built: which spacecraft books next, and whether it leaves contested station time to the others. */
interface Strategy {
  order: 'furthestBehind' | 'leastSpare';
  avoidContested: boolean;
}

const STRATEGIES: Strategy[] = [
  { order: 'furthestBehind', avoidContested: false },
  { order: 'furthestBehind', avoidContested: true },
  { order: 'leastSpare', avoidContested: false },
  { order: 'leastSpare', avoidContested: true },
];

/** The best contact the spacecraft can still take, given the station bookings, their setup gaps and its own bookings. */
const bestFree = (craft: string, contacts: Contact[], schedule: Contact[], inputs: ContactPlanInputs, avoidContested: boolean): Contact | null => {
  const gapMs = inputs.setupGapS * 1000;
  let best: Contact | null = null;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (const contact of contacts.filter((c) => c.craft === craft)) {
    const busy = schedule.filter((s) => s.site === contact.site || s.craft === craft).map((s) => (s.craft === craft ? s : { startMs: s.startMs - gapMs, endMs: s.endMs + gapMs }));

    for (const part of freeParts(contact, busy)) {
      const length = part.endMs - part.startMs;
      const score = length - (avoidContested ? contestedMs(part, contacts, gapMs) : 0);

      if (length >= Math.max(inputs.minContactS, 1) * 1000 && score > bestScore) {
        best = part;
        bestScore = score;
      }
    }
  }

  return best;
};

interface Draft {
  schedule: Contact[];
  scheduled: Map<string, number>;
}

/** Books contacts one at a time until every need is met or no usable contact is left. */
const draftSchedule = (
  contacts: Contact[],
  crafts: string[],
  inputs: ContactPlanInputs,
  neededS: Map<string, number>,
  available: Map<string, number>,
  strategy: Strategy
): Draft => {
  const schedule: Contact[] = [];
  const scheduled = new Map(crafts.map((id) => [id, 0]));
  const open = new Set(crafts);
  // Without a need, the share of the spacecraft's own contact time keeps the split between spacecraft even.
  const progress = (id: string): number => {
    const goal = Math.min(neededS.get(id)!, available.get(id)!);

    return goal > 0 ? scheduled.get(id)! / goal : 1;
  };
  // Contact time beyond the need. A spacecraft without a need comes last.
  const spare = (id: string): number => (Number.isFinite(neededS.get(id)!) ? available.get(id)! - neededS.get(id)! : Number.MAX_VALUE);
  const rank = strategy.order === 'leastSpare' ? spare : progress;

  while (open.size > 0) {
    const id = [...open].reduce((a, b) => (rank(b) < rank(a) ? b : a));
    const remainingS = neededS.get(id)! - scheduled.get(id)!;
    const free = remainingS > 0 ? bestFree(id, contacts, schedule, inputs, strategy.avoidContested) : null;

    if (!free) {
      open.delete(id);
      continue;
    }
    // Release the station once the need is met.
    const usedMs = Math.min(free.endMs - free.startMs, Math.max(Math.ceil(remainingS), inputs.minContactS) * 1000);

    schedule.push({ ...free, endMs: free.startMs + usedMs });
    scheduled.set(id, scheduled.get(id)! + usedMs / 1000);
  }

  return { schedule, scheduled };
};

/**
 * Suggests a schedule: tries each strategy and keeps the one that leaves the least data undelivered, then the one with the
 * most contact time. One spacecraft per station at a time, one station per spacecraft at a time. It is a good schedule, not a proven
 * best one, which is why each spacecraft also reports its upper bound.
 */
export const buildContactPlan = (contacts: Contact[], crafts: string[], inputs: ContactPlanInputs): ContactPlan => {
  const available = new Map(crafts.map((id) => [id, unionSeconds(contacts.filter((c) => c.craft === id))]));
  const neededS = new Map(
    crafts.map((id) => {
      const need = inputs.needMb.get(id);

      return [id, need === undefined || inputs.rateMbps <= 0 ? Number.POSITIVE_INFINITY : (need * BITS_PER_BYTE) / inputs.rateMbps];
    })
  );
  const withNeed = crafts.filter((id) => Number.isFinite(neededS.get(id)!));
  const unmetS = ({ scheduled }: Draft): number => withNeed.reduce((sum, id) => sum + Math.max(0, neededS.get(id)! - scheduled.get(id)!), 0);
  const totalS = ({ scheduled }: Draft): number => crafts.reduce((sum, id) => sum + scheduled.get(id)!, 0);
  // Without needs, "least spare" would give one spacecraft everything.
  const { schedule, scheduled } = STRATEGIES.filter(({ order }) => withNeed.length > 0 || order === 'furthestBehind')
    .map((strategy) => draftSchedule(contacts, crafts, inputs, neededS, available, strategy))
    .reduce((a, b) => (unmetS(b) < unmetS(a) || (unmetS(b) === unmetS(a) && totalS(b) > totalS(a)) ? b : a));

  return {
    conflicts: stationConflicts(contacts, inputs.setupGapS),
    schedule: schedule.sort(byStart),
    crafts: crafts.map((craft) => {
      const scheduledS = scheduled.get(craft)!, availableS = available.get(craft)!;
      const needMb = inputs.needMb.get(craft) ?? null;
      const scheduledMb = volumeMb(scheduledS, inputs.rateMbps);

      return {
        craft,
        scheduledS: Math.round(scheduledS),
        availableS: Math.round(availableS),
        needMb,
        scheduledMb,
        availableMb: volumeMb(availableS, inputs.rateMbps),
        shortfallMb: needMb === null || inputs.rateMbps <= 0 ? null : Math.max(0, needMb - scheduledMb),
      };
    }),
  };
};
