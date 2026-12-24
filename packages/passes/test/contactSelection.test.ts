import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { stationConflicts } from '../src/conflicts';
import { buildContactPlan } from '../src/contactPlan';
import { canBook, selectContacts, splitHandovers } from '../src/contactSelection';
import type { ContactCandidate } from '../src/contactSelection';
import { contactGaps } from '../src/contactTimes';

const MIN = 60_000;
const contact = (craft: string, site: string, fromMin: number, toMin: number, over: Partial<ContactCandidate> = {}): ContactCandidate =>
  ({ craft, site, startMs: fromMin * MIN, endMs: toMin * MIN, priority: 1, maxElevationDeg: 45, ...over });
const names = (contacts: ContactCandidate[]) => contacts.map((c) => `${c.craft}@${c.site}`).sort();

/** Repeatable contacts of six spacecraft over three sites in a day. */
const manyContacts = (seed: number): ContactCandidate[] => {
  let state = seed;
  const random = () => (state = (state * 48271) % 2147483647) / 2147483647;

  return Array.from({ length: 60 }, () => {
    const from = Math.floor(random() * 1400);

    return contact(`c${Math.floor(random() * 6)}`, `s${Math.floor(random() * 3)}`, from, from + 4 + Math.floor(random() * 12), {
      priority: 1 + Math.floor(random() * 2),
      maxElevationDeg: random() * 90,
    });
  });
};

describe('contact selection', () => {
  it('chooses by priority, then quality, then site', () => {
    const low = contact('A', 'X', 0, 20, { maxElevationDeg: 80 });
    const high = contact('B', 'X', 5, 10, { priority: 2, maxElevationDeg: 10 });

    expect(names(selectContacts([low, high]))).toEqual(['B@X']);
    expect(names(selectContacts([low, { ...high, priority: 1 }]))).toEqual(['A@X']);
    expect(names(selectContacts([contact('A', 'X', 0, 10), contact('A', 'Y', 0, 10)], { sitePriority: (c) => (c.site === 'Y' ? 1 : 0) }))).toEqual(['A@Y']);
  });

  it('counts the setup time between contacts at a site, and not between sites', () => {
    const first = contact('A', 'X', 0, 10);

    expect(canBook(contact('B', 'X', 12, 20), [first], { setupMs: 2 * MIN })).toBe(true);
    expect(canBook(contact('B', 'X', 12, 20), [first], { setupMs: 2 * MIN + 1 })).toBe(false);
    expect(canBook(contact('A', 'Y', 10, 20), [first], { setupMs: 5 * MIN })).toBe(true);
  });

  it('gives each site its own number of channels', () => {
    const all = ['X', 'Y'].flatMap((site) => ['A', 'B', 'C'].map((craft) => contact(craft + site, site, 0, 10)));

    expect(names(selectContacts(all, { channels: (c) => (c.site === 'X' ? 2 : 1) }))).toEqual(['AX@X', 'AY@Y', 'BX@X']);
    expect(selectContacts(all, { channels: () => 0 })).toEqual([]);
  });

  it('splits a handover in the middle of the overlap', () => {
    const parts = splitHandovers([contact('A', 'X', 0, 10), contact('A', 'Y', 6, 16)], MIN);

    expect(parts.map((p) => [p.contact.site, p.startMs / MIN, p.endMs / MIN])).toEqual([['X', 0, 8], ['Y', 8, 16]]);
    expect(splitHandovers([], MIN)).toEqual([]);
  });

  it('finds the gaps inside the window only', () => {
    const gaps = contactGaps([contact('A', 'X', -5, 2), contact('A', 'Y', 4, 6), contact('A', 'X', 5, 7), contact('A', 'X', 20, 30)], { startMs: 0, endMs: 10 * MIN });

    expect(gaps.map((g) => [g.startMs / MIN, g.endMs / MIN])).toEqual([[2, 4], [7, 10]]);
  });

  it('makes schedules without a conflict, by the same check as the plan for data needs', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const contacts = manyContacts(seed);
      const setupS = 120;

      for (const quality of ['maxElevation', 'maxTotalTime'] as const) {
        const chosen = selectContacts(contacts, { quality, setupMs: setupS * 1000 });

        expect(chosen.length).toBeGreaterThan(10);
        expect(stationConflicts(chosen, setupS)).toEqual([]);
      }
      const { schedule } = buildContactPlan(contacts, [...new Set(contacts.map((c) => c.craft))], { setupGapS: setupS, rateMbps: 0, needMb: new Map(), minContactS: 60 });

      expect(schedule.length).toBeGreaterThan(10);
      expect(stationConflicts(schedule, setupS)).toEqual([]);
      schedule.forEach((c, i) => expect(canBook(c, schedule.slice(0, i))).toBe(true));
    }
  });

  it('loads no orbit library', () => {
    for (const file of ['conflicts', 'contactTimes', 'contactPlan', 'contactSelection', 'fixedContacts']) {
      const from = [...readFileSync(new URL(`../src/${file}.ts`, import.meta.url), 'utf8').matchAll(/from '([^']+)'/g)].map((m) => m[1]);

      expect(from.filter((name) => !['./conflicts', './contactTimes'].includes(name))).toEqual([]);
    }
  });
});
