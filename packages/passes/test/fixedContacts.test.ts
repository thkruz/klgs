import { describe, expect, it } from 'vitest';
import { type FixedContactOptions, type PassWindow, placeFixedContacts } from '../src/fixedContacts';

const MIN = 60_000;
/** A pass; all times in minutes. */
const pass = (craft: string, start: number, end: number, top: number, maxElevationDeg: number): PassWindow => ({ craft, startMs: start * MIN, endMs: end * MIN, maxElevationMs: top * MIN, maxElevationDeg });
const place = (passes: PassWindow[], options: Partial<FixedContactOptions> = {}) => placeFixedContacts(passes, { durationMs: 2 * MIN, ...options });
/** Craft, start and end in minutes, in order. */
const times = (plan: ReturnType<typeof place>) => plan.contacts.map((c) => [c.pass.craft, c.startMs / MIN, c.endMs / MIN]);

describe('contacts of a fixed length', () => {
  it('has its middle at the maximum elevation', () => {
    const plan = place([pass('A', 0, 20, 10, 50)]);

    expect(plan.skipped).toEqual([]);
    expect(plan.contacts).toMatchObject([{ startMs: 9 * MIN, endMs: 11 * MIN, shiftMs: 0, channel: 0 }]);
  });

  it('stays inside the pass when the maximum is near its start or end', () => {
    expect(place([pass('A', 0, 8, 0.5, 30)]).contacts).toMatchObject([{ startMs: 0, endMs: 2 * MIN, shiftMs: 0.5 * MIN }]);
    expect(place([pass('A', 0, 8, 7.5, 30)]).contacts).toMatchObject([{ startMs: 6 * MIN, endMs: 8 * MIN, shiftMs: 0.5 * MIN }]);
  });

  it('moves the lower pass when the time is taken', () => {
    const plan = place([pass('B', 0, 20, 10, 40), pass('A', 0, 20, 10, 50)]);

    // 7 and 11 are equally close: the earlier one
    expect(times(plan)).toEqual([['B', 7, 9], ['A', 9, 11]]);
    expect(plan.contacts.map((c) => c.shiftMs)).toEqual([2 * MIN, 0]);
  });

  it('uses the next channel before it moves a contact', () => {
    const plan = place([pass('A', 0, 20, 10, 50), pass('B', 0, 20, 10, 40), pass('C', 0, 20, 10, 30)], { channels: 2 });

    expect(plan.contacts.map((c) => [c.pass.craft, c.channel, c.shiftMs / MIN])).toEqual([['C', 0, 2], ['A', 0, 0], ['B', 1, 0]]);
  });

  it('fills a gap that is as long as the contact', () => {
    const plan = place([pass('A', 0, 2, 1, 90), pass('B', 4, 6, 5, 80), pass('C', 0, 6, 1, 10)]);

    expect(times(plan)).toEqual([['A', 0, 2], ['C', 2, 4], ['B', 4, 6]]);
  });

  it('says why it skips a pass', () => {
    const short = pass('S', 0, 1, 0.5, 30), blocked = pass('B', 9.5, 11.5, 10.5, 40);
    const plan = place([short, blocked, pass('A', 0, 20, 10, 50)]);

    expect(times(plan)).toEqual([['A', 9, 11]]);
    expect(plan.skipped).toEqual([{ pass: blocked, reason: 'conflict' }, { pass: short, reason: 'tooShort' }]);
  });

  it('takes a pass that is given twice only once', () => {
    expect(place([pass('A', 0, 20, 10, 50), pass('A', 0, 20, 10, 50)]).contacts).toHaveLength(1);
  });

  it('can keep only the highest pass of each spacecraft', () => {
    const passes = [pass('A', 0, 20, 10, 20), pass('A', 60, 80, 70, 65), pass('B', 30, 40, 35, 10)];

    expect(times(place(passes))).toHaveLength(3);
    expect(times(place(passes, { onePerCraft: true }))).toEqual([['B', 34, 36], ['A', 69, 71]]);
  });

  it('places passes in the chosen order', () => {
    // All three want 6 to 8 or near it. The first in order keeps its place.
    const passes = [pass('early', 0, 12, 6.5, 30), pass('high', 1, 13, 7, 80), pass('short', 2, 10, 6.8, 20)];
    const kept = (order?: FixedContactOptions['order']) => place(passes, { order }).contacts.filter((c) => c.shiftMs === 0).map((c) => c.pass.craft);

    expect(kept()).toEqual(['high']);
    expect(kept('earliest')).toEqual(['early']);
    expect(kept('shortestWindow')).toEqual(['short']);
  });

  it('refuses a contact without a length and a site without a channel', () => {
    for (const durationMs of [0, -1, NaN, Infinity]) expect(() => place([], { durationMs })).toThrow(RangeError);
    for (const channels of [0, 1.5, NaN]) expect(() => place([], { channels })).toThrow(RangeError);
  });
});
