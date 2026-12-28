import { describe, expect, it } from 'vitest';
import { passConflicts, stationConflicts } from '../src/conflicts';

const pass = (aosMs: number, losMs: number, maxElevationDeg = 40) => ({ aosMs, losMs, maxElevationDeg });

it('orders contacts before pairing them and reports signed gaps in seconds at the same site', () => {
  const first = { craft: 'a', site: 'west', startMs: 1000, endMs: 6000 };
  const overlap = { craft: 'b', site: 'west', startMs: 4000, endMs: 7000 };
  const next = { craft: 'c', site: 'west', startMs: 8000, endMs: 9500 };
  const other = { ...overlap, craft: 'd', site: 'east' };
  expect(stationConflicts([next, other, overlap, first], 2)).toEqual([
    { site: 'west', first, second: overlap, gapS: -2 },
    { site: 'west', first: overlap, second: next, gapS: 1 },
  ]);
});

it('orders simultaneous conflicts by the actual start of the overlap', () => {
  const windows = passConflicts(['a', 'b', 'c', 'd'].map((craft, i) => ({ craft, passes: [pass(i * 1000, 5000)] })));
  expect(windows.map((w) => w.fromMs)).toEqual([1000, 2000, 2000, 3000, 3000, 3000]);
});

describe('passes that need one dish at the same time', () => {
  it('gives the common time, with the spacecraft that rises first in front', () => {
    expect(passConflicts([{ craft: 'b', passes: [pass(300, 900, 70)] }, { craft: 'a', passes: [pass(0, 600)] }])).toEqual([
      { fromMs: 300, toMs: 600, passes: [{ craft: 'a', ...pass(0, 600) }, { craft: 'b', ...pass(300, 900, 70) }] },
    ]);
  });

  it('finds a short pass inside a long one, and each pair of three', () => {
    const found = passConflicts([{ craft: 'a', passes: [pass(0, 1000)] }, { craft: 'b', passes: [pass(200, 400)] }, { craft: 'c', passes: [pass(300, 500)] }]);
    expect(found.map((c) => [c.fromMs, c.toMs, ...c.passes.map((p) => p.craft)])).toEqual([[200, 400, 'a', 'b'], [300, 500, 'a', 'c'], [300, 400, 'b', 'c']]);
  });

  it('has none for passes that only touch, for one spacecraft, and for a conflict that is over', () => {
    expect(passConflicts([{ craft: 'a', passes: [pass(0, 600)] }, { craft: 'b', passes: [pass(600, 900)] }])).toEqual([]);
    expect(passConflicts([{ craft: 'a', passes: [pass(0, 600), pass(500, 900)] }])).toEqual([]);
    const both = [{ craft: 'a', passes: [pass(0, 600)] }, { craft: 'b', passes: [pass(300, 900)] }];
    expect(passConflicts(both, 599)).toHaveLength(1);
    expect(passConflicts(both, 600)).toEqual([]);
  });

  it('counts the setup time only when it is given', () => {
    const near = [{ craft: 'a', passes: [pass(0, 600_000)] }, { craft: 'b', passes: [pass(620_000, 900_000)] }];
    expect(passConflicts(near)).toEqual([]);
    expect(passConflicts(near, -Infinity, 20)).toEqual([]);
    expect(passConflicts(near, -Infinity, 30).map((c) => [c.fromMs, c.toMs])).toEqual([[620_000, 630_000]]);
  });
});
