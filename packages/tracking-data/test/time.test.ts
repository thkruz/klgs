import { describe, expect, it } from 'vitest';
import { formatTime, parseTime } from '../src/time';

describe('tracking time tag boundaries', () => {
  it('accepts both four-digit year limits and rejects instants just outside them', () => {
    const first = '0000-01-01T00:00:00.000';
    const last = '9999-12-31T23:59:59.999';
    expect(formatTime(Date.parse(first + 'Z'))).toBe(first);
    expect(formatTime(Date.parse(last + 'Z'))).toBe(last);
    expect(() => formatTime(Date.parse(first + 'Z') - 1)).toThrow(/outside the years/);
    expect(() => formatTime(Date.parse(last + 'Z') + 1)).toThrow(/outside the years/);
    expect(() => formatTime(NaN)).toThrow(/not a time/);
  });

  it('rejects normalized dates, overflowing clock fields and extra text', () => {
    for (const text of [
      '2023-366T00:00:00', '2024-000T00:00:00', '2024-03-00T00:00:00',
      '2024-01-01T24:00:00', '2024-01-01T00:60:00', '2024-12-31T23:59:61',
    ]) expect(() => parseTime(text, true), text).toThrow(/not a real time/);
    for (const text of ['x2024-001T00:00:00', '2024-001T00:00:00Zx']) {
      expect(() => parseTime(text, true), text).toThrow(/not a time tag/);
    }
  });

  it('retains leading and internal fractional zeros in the ordering key', () => {
    const tag = parseTime('2024-060T12:34:56.0010200Z', false);
    expect(tag.key).toBe(parseTime('2024-02-29T12:34:56.00102', false).key);
    expect(tag.key > parseTime('2024-060T12:34:56.00101', false).key).toBe(true);
    expect(tag.key < parseTime('2024-060T12:34:56.002', false).key).toBe(true);
  });

  it('rounds to microseconds and carries into the next day', () => {
    expect(formatTime(0.005)).toBe('1970-01-01T00:00:00.000005');
    expect(formatTime(86_399_999.9999)).toBe('1970-01-02T00:00:00.000');
  });

  it('accepts a leap tag only in the final minute of a month when allowed', () => {
    const leap = '2016-12-31T23:59:60.500';
    const tag = parseTime(leap, true);
    expect(formatTime(tag.ms, tag.leapSecond)).toBe(leap);
    expect(() => parseTime(leap, false)).toThrow(/no leap second/);
    for (const text of ['2016-12-30T23:59:60', '2016-12-31T22:59:60', '2016-12-31T23:58:60']) {
      expect(() => parseTime(text, true), text).toThrow(/no leap second/);
    }
    expect(() => formatTime(Date.UTC(2016, 11, 31), true)).toThrow(/no leap second/);
    expect(() => formatTime(Date.UTC(2017, 0, 1, 0, 1), true)).toThrow(/no leap second/);
  });
});
