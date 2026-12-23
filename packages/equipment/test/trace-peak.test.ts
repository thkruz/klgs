import { describe, expect, it } from 'vitest';
import { findPeakPlateau, plateauAt } from '../src/index';

describe('peak search', () => {
  it('reads a flat top at its center', () => {
    expect(findPeakPlateau([-90, -40.2, -40, -40.4, -40.3, -90])).toEqual({ bin: 2, maxDbm: -40, start: 1, end: 4 });
    expect(findPeakPlateau([-90, -50, -90, -40, -90])).toEqual({ bin: 3, maxDbm: -40, start: 3, end: 3 });
  });

  it('looks only at finite points inside the length', () => {
    expect(findPeakPlateau([Number.NaN, -60, Number.POSITIVE_INFINITY, -10], 3)).toMatchObject({ bin: 1 });
    expect(findPeakPlateau([Number.NaN])).toBeNull();
  });

  it('keeps a fixed marker where it is', () => {
    const data = [-90, -40.2, -40, -90];
    expect(plateauAt(data, 4, 1)).toEqual({ bin: 1, maxDbm: -40.2, start: 1, end: 2 });
    expect(plateauAt(data, 4, 9)).toMatchObject({ bin: 9, start: 9, end: 9 });
  });
});
