import type { Contact } from './conflicts';

/** A contact that a schedule can take, whole. */
export interface ContactCandidate extends Contact {
  /** Higher is more important, and always comes before quality. */
  priority: number;
  maxElevationDeg: number;
}

/** What makes one contact better than another of the same priority. */
export type ContactQuality = 'maxElevation' | 'longestDuration' | 'priority' | 'earliest' | 'maxTotalTime';

export interface SelectionRules<C extends Contact = Contact> {
  /** Time a site needs between two contacts on one channel, in milliseconds. */
  setupMs?: number;
  /** Contacts that the site of this contact can run at the same time (default 1). */
  channels?: (contact: C) => number;
  /** A spacecraft has at most one contact at a time (default true). */
  oneSitePerCraft?: boolean;
  maxPerCraft?: number;
  maxPerSite?: number;
}

export interface SelectionOptions<C extends ContactCandidate = ContactCandidate> extends SelectionRules<C> {
  quality?: ContactQuality;
  /** Decides between contacts of the same priority and quality; higher is preferred. */
  sitePriority?: (contact: C) => number;
}

/** Most exchanges of the search for more contact time. */
const MAX_EXCHANGES = 50;

const lengthMs = (c: Contact): number => c.endMs - c.startMs;

/** True if one contact starts before the other, with its setup time, is over. */
export const contactsOverlap = (a: Contact, b: Contact, setupMs = 0): boolean => a.endMs + setupMs > b.startMs && a.startMs < b.endMs + setupMs;

/** True if the site has a free channel for the whole contact. */
const hasChannel = (contact: Contact, booked: readonly Contact[], channels: number, setupMs: number): boolean => {
  const overlapping = booked.filter((b) => b.site === contact.site && contactsOverlap(contact, b, setupMs));

  if (overlapping.length < channels) {
    return true;
  }

  // The most contacts at one time. At equal times, ends come before starts.
  const events = overlapping.flatMap((b) => [[b.startMs, 1], [b.endMs + setupMs, -1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let active = 0;
  let peak = 0;

  for (const [, step] of events) {
    active += step;
    peak = Math.max(peak, active);
  }

  return peak + 1 <= channels;
};

/** True if the whole contact fits beside the booked ones. */
export const canBook = <C extends Contact>(contact: C, booked: readonly C[], rules: SelectionRules<C> = {}): boolean => {
  const { setupMs = 0, channels = () => 1, oneSitePerCraft = true, maxPerCraft = Infinity, maxPerSite = Infinity } = rules;

  if (booked.filter((b) => b.craft === contact.craft).length >= maxPerCraft || booked.filter((b) => b.site === contact.site).length >= maxPerSite) {
    return false;
  }
  // No setup time here: a handover to the next site may follow at once.
  if (oneSitePerCraft && booked.some((b) => b.craft === contact.craft && contactsOverlap(contact, b))) {
    return false;
  }

  return hasChannel(contact, booked, channels(contact), setupMs);
};

const qualityOf = (contact: ContactCandidate, quality: ContactQuality): number => {
  switch (quality) {
    case 'longestDuration':
    case 'maxTotalTime':
      return lengthMs(contact);
    case 'priority':
      return 0;
    case 'earliest':
      return -contact.startMs;
    default:
      return contact.maxElevationDeg;
  }
};

/**
 * Takes one contact out and fills its place again, longest first, as long as the total contact time grows. A contact is
 * never replaced by one of lower priority.
 */
const exchange = <C extends ContactCandidate>(candidates: readonly C[], first: readonly C[], rules: SelectionRules<C>): C[] => {
  const byLength = [...candidates].sort((a, b) => lengthMs(b) - lengthMs(a));
  let booked = [...first];

  const improve = (): C[] | null => {
    for (const removed of booked) {
      const kept = booked.filter((b) => b !== removed);
      const added: C[] = [];

      for (const c of byLength) {
        if (c !== removed && c.priority >= removed.priority && !booked.includes(c) && canBook(c, [...kept, ...added], rules)) {
          added.push(c);
        }
      }
      if (added.reduce((sum, c) => sum + lengthMs(c), 0) > lengthMs(removed)) {
        return [...kept, ...added];
      }
    }

    return null;
  };

  for (let i = 0; i < MAX_EXCHANGES; i++) {
    const better = improve();

    if (!better) {
      break;
    }
    booked = better;
  }

  return booked;
};

/**
 * Chooses whole contacts: the best one first, by priority, then quality, then site priority, and each next one that still
 * fits. With the quality `maxTotalTime` it then exchanges contacts for more contact time. It is a good schedule, not a
 * proven best one. The result is in the order of booking. `buildContactPlan` is for spacecraft that need an amount of
 * data; it can use a part of a contact.
 */
export const selectContacts = <C extends ContactCandidate>(candidates: readonly C[], options: SelectionOptions<C> = {}): C[] => {
  const { quality = 'maxElevation', sitePriority = () => 0 } = options;
  const ranked = candidates
    .map((contact) => ({ contact, quality: qualityOf(contact, quality), site: sitePriority(contact) }))
    .sort((a, b) => b.contact.priority - a.contact.priority || b.quality - a.quality || b.site - a.site)
    .map(({ contact }) => contact);
  const booked: C[] = [];

  for (const contact of ranked) {
    if (canBook(contact, booked, options)) {
      booked.push(contact);
    }
  }

  return quality === 'maxTotalTime' ? exchange(ranked, booked, options) : booked;
};

/** A contact, or the part of it that is left after a handover. */
export interface ContactPart<C extends Contact> { contact: C; startMs: number; endMs: number }

/**
 * Splits overlapping contacts of one spacecraft over different sites in the middle of each overlap, so that it can go on at the
 * next site. A part shorter than `minPartMs` is dropped; a contact that was not cut stays, whatever its length. A contact
 * that lies inside another one stays whole and competes with it.
 */
export const splitHandovers = <C extends Contact>(contacts: readonly C[], minPartMs: number): ContactPart<C>[] => {
  const parts: ContactPart<C>[] = [];
  const add = (contact: C, startMs: number, endMs: number): void => {
    if ((startMs === contact.startMs && endMs === contact.endMs) || endMs - startMs >= minPartMs) {
      parts.push({ contact, startMs, endMs });
    }
  };

  for (const craft of new Set(contacts.map((c) => c.craft))) {
    const [first, ...others] = contacts.filter((c) => c.craft === craft).sort((a, b) => a.startMs - b.startMs);
    let current = first;
    let from = first.startMs;

    for (const next of others) {
      if (next.site === current.site || next.startMs >= current.endMs) {
        add(current, from, current.endMs);
        current = next;
        from = next.startMs;
      } else if (next.endMs <= current.endMs) {
        add(next, next.startMs, next.endMs);
      } else {
        const handoverMs = (next.startMs + current.endMs) / 2;

        add(current, from, handoverMs);
        current = next;
        from = handoverMs;
      }
    }
    add(current, from, current.endMs);
  }

  return parts;
};
