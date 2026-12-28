import { describe, expect, it } from 'vitest';
import { RangeSet } from '../src/ranges';

const span = (start: number, end: number) => ({ start, end });

describe('file delivery byte ranges', () => {
  it('merges unsorted, touching and nested requests before limiting the number of ranges', () => {
    const held = new RangeSet();
    held.add(20, 25);
    expect(held.addAll([span(40, 50), span(12, 20), span(10, 12), span(13, 15), span(2, 6), span(41, 55), span(60, 70)], 3)).toBe(8);
    expect(held.list).toEqual([span(2, 6), span(10, 25), span(40, 55)]);
    expect(held.size).toBe(34);
    held.clear();
    expect(held.size).toBe(0);
    expect(held.list).toEqual([]);
  });

  it('treats either touching edge as connected even with another range farther away', () => {
    const held = new RangeSet();
    held.add(5, 10);
    held.add(20, 25);
    expect(held.isIsland(1, 5)).toBe(false);
    expect(held.isIsland(10, 12)).toBe(false);
    expect(held.isIsland(11, 19)).toBe(true);
    expect(held.isIsland(10, 20)).toBe(false);
  });

  it('caps requests both inside the window and at the trailing gap', () => {
    const held = new RangeSet();
    held.add(2, 4);
    held.add(6, 8);
    held.add(12, 14);
    expect(held.gaps(0, 15, 0)).toEqual([]);
    expect(held.gaps(0, 15, 1)).toEqual([span(0, 2)]);
    expect(held.gaps(4, 15, 2)).toEqual([span(4, 6), span(8, 12)]);
    expect(held.gaps(4, 15, 3)).toEqual([span(4, 6), span(8, 12), span(14, 15)]);
    expect(held.gaps(4, 4)).toEqual([]);
  });
});
