import { describe, expect, it } from 'vitest';
import { LinkFrameError, decodeAsciiTime, decodeCcs, decodeCds, decodeCuc, encodeAsciiTime, encodeCcs, encodeCds, encodeCuc } from '../src';
import type { CalendarTime, Cds, Cuc } from '../src';
import { hex, random, unhex } from './util';

const refusesEveryCut = (bytes: Uint8Array, decode: (b: Uint8Array) => unknown) => {
  for (let n = 0; n < bytes.length; n++) expect(() => decode(bytes.subarray(0, n))).toThrow(expect.objectContaining({ code: 'truncated' }));
  expect(() => decode(Uint8Array.of(...bytes, 0))).toThrow(expect.objectContaining({ code: 'length' }));
};

it('uses Gregorian century rules for the calendar and ordinal forms', () => {
  for (const year of [1900, 2000, 2024, 2100]) {
    const leap = year === 2000 || year === 2024;
    for (const date of ['02-29', '366']) {
      const tag = year + '-' + date + 'T00:00:00Z';
      if (leap) expect(encodeAsciiTime(decodeCcs(encodeCcs(decodeAsciiTime(tag))))).toBe(tag);
      else expect(() => decodeAsciiTime(tag)).toThrow(LinkFrameError);
    }
  }
});

describe('CUC', () => {
  it('lays out the P-field and T-field', () => {
    const t: Cuc = { level: 1, seconds: 0x01020304n, coarseOctets: 4, fraction: 0x8000n, fineOctets: 2, mission: 0 };
    // 0 001 11 10
    expect(hex(encodeCuc(t))).toBe('1e010203048000');
    expect(hex(encodeCuc(t, { pField: false }))).toBe('010203048000');
    expect(decodeCuc(unhex('010203048000'), { level: 1, coarseOctets: 4, fineOctets: 2 })).toEqual(t);
  });
  it('extends the P-field for longer counts', () => {
    const t: Cuc = { level: 2, seconds: 1n, coarseOctets: 5, fraction: 1n, fineOctets: 4, mission: 2 };
    // 1 010 11 11, then 0 01 001 10
    expect(hex(encodeCuc(t))).toBe('af26000000000100000001');
    expect(decodeCuc(encodeCuc(t))).toEqual(t);
  });
  it('round trips every width and refuses bad input', () => {
    const r = random(4);
    for (let coarse = 1; coarse <= 7; coarse++) {
      for (let fine = 0; fine <= 10; fine++) {
        const t: Cuc = { level: 1, seconds: BigInt(r.int(0, 255)), coarseOctets: coarse, fraction: fine ? BigInt(r.int(0, 255)) : 0n, fineOctets: fine, mission: 0 };
        expect(decodeCuc(encodeCuc(t))).toEqual(t);
      }
    }
    refusesEveryCut(encodeCuc({ level: 1, seconds: 9n, coarseOctets: 6, fraction: 9n, fineOctets: 3 }), decodeCuc);
    expect(() => decodeCuc(unhex('4000'))).toThrow(/not CUC/);
    expect(() => decodeCuc(unhex('9c80000000000000'))).toThrow(/two octets/);
    expect(() => encodeCuc({ level: 1, seconds: 256n, coarseOctets: 1, fraction: 0n, fineOctets: 0 })).toThrow(LinkFrameError);
  });
});

describe('CDS', () => {
  it('lays out 16 and 24 bit days with microseconds and picoseconds', () => {
    const us: Cds = { level: 1, day: 0x1234, dayOctets: 2, msOfDay: 1000, resolution: 'us', subMs: 999 };
    expect(hex(encodeCds(us))).toBe('411234000003e803e7');
    const ps: Cds = { level: 2, day: 0x010203, dayOctets: 3, msOfDay: 86_400_999, resolution: 'ps', subMs: 999_999_999 };
    expect(hex(encodeCds(ps))).toBe('4e01020305265fe73b9ac9ff');
    const ms: Cds = { level: 1, day: 1, dayOctets: 2, msOfDay: 2, resolution: 'ms', subMs: 0 };
    expect(hex(encodeCds(ms))).toBe('40000100000002');
    for (const t of [us, ps, ms]) {
      expect(decodeCds(encodeCds(t))).toEqual(t);
      expect(decodeCds(encodeCds(t, { pField: false }), t)).toEqual(t);
      refusesEveryCut(encodeCds(t), decodeCds);
    }
  });
  it('refuses values out of range', () => {
    expect(() => decodeCds(unhex('40000005265fe8'))).toThrow(/range/);
    expect(() => decodeCds(unhex('4300000000000000'))).toThrow(/reserved/);
    expect(() => encodeCds({ level: 1, day: 65536, dayOctets: 2, msOfDay: 0, resolution: 'ms', subMs: 0 })).toThrow(LinkFrameError);
  });
});

describe('calendar codes', () => {
  // The two examples of 301.0-B-4 3.5.1.1 and 3.5.1.2.
  const a: CalendarTime = { year: 1988, month: 1, day: 18, hour: 17, minute: 20, second: 43, fraction: '123456' };
  const b: CalendarTime = { year: 1988, dayOfYear: 18, hour: 17, minute: 20, second: 43, fraction: '123456' };
  it('encodes the ASCII examples of the book', () => {
    expect(encodeAsciiTime(a)).toBe('1988-01-18T17:20:43.123456Z');
    expect(encodeAsciiTime(b)).toBe('1988-018T17:20:43.123456Z');
    expect(decodeAsciiTime('1988-01-18T17:20:43.123456Z')).toEqual(a);
    expect(decodeAsciiTime('1988-018T17:20:43.123456')).toEqual(b);
    expect(encodeAsciiTime({ ...a, fraction: '', second: 60 }, { z: false })).toBe('1988-01-18T17:20:60');
  });
  it('refuses bad ASCII', () => {
    for (const bad of ['1988-13-01T00:00:00', '1987-02-29T00:00:00', '1987-366T00:00:00', '1988-01-18T24:00:00', '1988-01-18T00:00:61', '1988-01-18', '88-01-18T00:00:00', '1988-01-18T17:20:43.Z', '1988-01-18 17:20:43']) {
      expect(() => decodeAsciiTime(bad)).toThrow(LinkFrameError);
    }
  });
  it('lays out CCS as BCD', () => {
    // 0 101 0 011
    expect(hex(encodeCcs(a))).toBe('5319880118172043123456');
    expect(hex(encodeCcs(b))).toBe('5b19880018172043123456');
    for (const t of [a, b, { ...a, fraction: '' }, { ...b, fraction: '012345678901' }]) {
      expect(decodeCcs(encodeCcs(t))).toEqual(t);
      refusesEveryCut(encodeCcs(t), decodeCcs);
    }
    expect(decodeCcs(encodeCcs(a, { pField: false }), { dayOfYear: false, fractionOctets: 3 })).toEqual(a);
  });
  it('refuses bad CCS', () => {
    expect(() => encodeCcs({ ...a, fraction: '1' })).toThrow(LinkFrameError);
    expect(() => decodeCcs(unhex('501988011a172043'))).toThrow(/digit/);
    expect(() => decodeCcs(unhex('5719880118172043' + '00'.repeat(7)))).toThrow(/resolution/);
  });
});
