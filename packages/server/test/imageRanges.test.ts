import { describe, expect, it } from 'vitest';
import { missingRanges } from '../src/imageRanges';

const have = (...i: number[]) => new Map(i.map((k) => [k, true]));

describe('missingRanges', () => {
  it('joins neighbours and leaves out what has arrived', () => {
    expect(missingRanges(have(0, 3, 4), 8)).toEqual([[1, 2], [5, 3]]);
    expect(missingRanges(have(1), 3)).toEqual([[0, 1], [2, 1]]);
  });
  it('asks for the whole image when nothing has arrived, and for nothing when it is complete', () => {
    expect(missingRanges(have(), 3)).toBeNull();
    expect(missingRanges(have(0, 1, 2), 3)).toBeNull();
  });
  it('covers every gap within the most ranges a command takes', () => {
    const even = have(...Array.from({ length: 100 }, (_, i) => 2 * i));
    const r = missingRanges(even, 200)!;
    expect(r).toHaveLength(32);
    const asked = new Set(r.flatMap(([f, n]) => Array.from({ length: n }, (_, k) => f + k)));
    for (let i = 1; i < 200; i += 2) expect(asked.has(i)).toBe(true);
    expect(Math.max(...asked)).toBe(199);
  });
});
