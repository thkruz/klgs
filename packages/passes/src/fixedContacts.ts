import { byStart } from './conflicts';

/** A pass over one site. */
export interface PassWindow { craft: string; startMs: number; endMs: number; maxElevationDeg: number; maxElevationMs: number }

/** Which pass gets its place first. */
export type PlacementOrder = 'maxElevation' | 'earliest' | 'shortestWindow';

export interface FixedContactOptions {
  /** Length of each contact, in milliseconds. */
  durationMs: number;
  /** Contacts that the site can run at the same time (default 1). */
  channels?: number;
  /** Default `maxElevation`. */
  order?: PlacementOrder;
  /** Use only the highest pass of each spacecraft (default false). */
  onePerCraft?: boolean;
}

export interface FixedContact<P extends PassWindow = PassWindow> {
  pass: P;
  startMs: number;
  endMs: number;
  /** Time between the middle of the contact and the maximum elevation. */
  shiftMs: number;
  /** The first channel is 0. */
  channel: number;
}

export interface SkippedPass<P extends PassWindow = PassWindow> {
  pass: P;
  /** `tooShort`: the pass is shorter than the contact. `conflict`: no channel has a free place in the pass. */
  reason: 'tooShort' | 'conflict';
}

export interface FixedContactPlan<P extends PassWindow = PassWindow> {
  /** In order of start. */
  contacts: FixedContact<P>[];
  /** In order of placement. */
  skipped: SkippedPass<P>[];
}

type Booking = Pick<FixedContact, 'startMs' | 'endMs'>;

const ORDERS: Record<PlacementOrder, (a: PassWindow, b: PassWindow) => number> = {
  maxElevation: (a, b) => b.maxElevationDeg - a.maxElevationDeg || a.startMs - b.startMs,
  earliest: (a, b) => a.startMs - b.startMs || b.maxElevationDeg - a.maxElevationDeg,
  shortestWindow: (a, b) => a.endMs - a.startMs - (b.endMs - b.startMs) || b.maxElevationDeg - a.maxElevationDeg,
};

const clamp = (value: number, low: number, high: number): number => Math.min(Math.max(value, low), high);

/**
 * The free start from `firstMs` to `lastMs` that is closest to `idealMs`, or null. The bookings are in order and do not
 * overlap. A contact may start at the moment another one ends.
 */
const closestFreeStart = (bookings: readonly Booking[], firstMs: number, lastMs: number, durationMs: number, idealMs: number): number | null => {
  let best: number | null = null;
  let freeFromMs = firstMs;
  const tryUntil = (untilMs: number): void => {
    if (untilMs < freeFromMs) {
      return;
    }
    const start = clamp(idealMs, freeFromMs, untilMs);

    if (best === null || Math.abs(start - idealMs) < Math.abs(best - idealMs)) {
      best = start;
    }
  };

  for (const booking of bookings) {
    tryUntil(Math.min(booking.startMs - durationMs, lastMs));
    freeFromMs = Math.max(freeFromMs, booking.endMs);
  }
  tryUntil(lastMs);

  return best;
};

/** Each pass once, and with `onePerCraft` only the highest one of each spacecraft. */
const uniquePasses = <P extends PassWindow>(passes: readonly P[], onePerCraft: boolean): P[] => {
  const unique = [...new Map(passes.map((p) => [JSON.stringify([p.craft, p.startMs]), p])).values()];

  if (!onePerCraft) {
    return unique;
  }
  const highest = new Map<string, P>();

  for (const pass of unique) {
    const other = highest.get(pass.craft);

    if (!other || pass.maxElevationDeg > other.maxElevationDeg) {
      highest.set(pass.craft, pass);
    }
  }

  return [...highest.values()];
};

/**
 * Places one contact of a fixed length in each pass over one site, as close as possible to the maximum elevation. When all
 * channels are busy at that time, the contact moves inside its pass, on the channel where it moves least. A placed contact
 * never moves again, so the result is a good plan, not a proven best one.
 *
 * `selectContacts` takes whole passes or leaves them. `buildContactPlan` is for spacecraft that need an amount of data.
 */
export const placeFixedContacts = <P extends PassWindow>(passes: readonly P[], options: FixedContactOptions): FixedContactPlan<P> => {
  const { durationMs, channels = 1, order = 'maxElevation', onePerCraft = false } = options;

  if (!(durationMs > 0) || !Number.isFinite(durationMs)) {
    throw new RangeError(`durationMs must be more than 0: ${durationMs}`);
  }
  if (!Number.isInteger(channels) || channels < 1) {
    throw new RangeError(`channels must be a whole number from 1: ${channels}`);
  }

  const booked: Booking[][] = Array.from({ length: channels }, () => []);
  const contacts: FixedContact<P>[] = [];
  const skipped: SkippedPass<P>[] = [];

  for (const pass of uniquePasses(passes, onePerCraft).sort(ORDERS[order])) {
    const lastMs = pass.endMs - durationMs;

    if (lastMs < pass.startMs) {
      skipped.push({ pass, reason: 'tooShort' });
      continue;
    }

    const idealMs = clamp(pass.maxElevationMs - durationMs / 2, pass.startMs, lastMs);
    let place: { startMs: number; channel: number } | null = null;

    for (const [channel, bookings] of booked.entries()) {
      const startMs = closestFreeStart(bookings, pass.startMs, lastMs, durationMs, idealMs);

      if (startMs !== null && (!place || Math.abs(startMs - idealMs) < Math.abs(place.startMs - idealMs))) {
        place = { startMs, channel };
      }
    }
    if (!place) {
      skipped.push({ pass, reason: 'conflict' });
      continue;
    }

    const { startMs, channel } = place;
    const contact = { pass, startMs, endMs: startMs + durationMs, shiftMs: Math.abs(startMs + durationMs / 2 - pass.maxElevationMs), channel };

    contacts.push(contact);
    booked[channel].push(contact);
    booked[channel].sort(byStart);
  }

  return { contacts: contacts.sort(byStart), skipped };
};
