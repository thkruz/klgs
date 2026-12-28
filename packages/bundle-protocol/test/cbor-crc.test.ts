import { describe, expect, it } from 'vitest';
import { WireError, crc16, crc32c, decodeCbor, encodeCbor } from '../src';
import type { Cbor } from '../src';
import { hex, text, unhex } from './hex';

describe('CBOR', () => {
  it('uses the shortest width at each unsigned integer boundary', () => {
    expect(hex(encodeCbor(255))).toBe('18ff');
    expect(hex(encodeCbor(65535))).toBe('19ffff');
    expect(hex(encodeCbor(4294967295))).toBe('1affffffff');
  });

  // From RFC 8949 Appendix A.
  const examples: [Cbor, string][] = [
    [0, '00'], [10, '0a'], [23, '17'], [24, '1818'], [100, '1864'], [1000, '1903e8'], [1000000, '1a000f4240'], [1000000000000, '1b000000e8d4a51000'],
    [18446744073709551615n, '1bffffffffffffffff'], [-1, '20'], [-10, '29'], [-100, '3863'], [-1000, '3903e7'], [-18446744073709551616n, '3bffffffffffffffff'],
    [new Uint8Array(0), '40'], [unhex('01020304'), '4401020304'], ['', '60'], ['IETF', '6449455446'], ['\u00fc', '62c3bc'],
    [[], '80'], [[1, 2, 3], '83010203'], [[1, [2, 3], [4, 5]], '8301820203820405'],
  ];
  it.each(examples.map(([value, bytes]) => ({ value, bytes })))('encodes and decodes the RFC 8949 example $bytes', ({ value, bytes }) => {
    expect(hex(encodeCbor(value))).toBe(bytes);
    expect(decodeCbor(unhex(bytes))).toEqual(value);
  });

  it.each([
    ['an integer that is not shortest', '1817'], ['a 2-byte form of 255', '1900ff'], ['a length that is not shortest', '580161'],
    ['an indefinite array inside', '9f01ff'], ['an indefinite byte string', '5f4101ff'], ['a reserved length', '1c'], ['a map', 'a0'], ['a tag', 'c001'], ['a float', 'f93c00'],
    ['extra bytes', '0000'], ['nothing', ''], ['a cut integer', '19'], ['a cut byte string', '4401'], ['a cut array', '8201'],
    ['a huge array length', '9bffffffffffffffff'], ['bad UTF-8', '61ff'], ['deep nesting', '81'.repeat(40) + '00'],
  ])('refuses %s', (_, bytes) => { expect(() => decodeCbor(unhex(bytes))).toThrow(WireError); });

  it('refuses numbers that are not exact', () => {
    for (const v of [1.5, NaN, 2 ** 53, 2n ** 64n]) expect(() => encodeCbor(v)).toThrow(RangeError);
  });
});

it('CRC check values of the published algorithms', () => {
  expect(crc16(text('123456789'))).toBe(0x906e);
  expect(crc32c(text('123456789'))).toBe(0xe3069283);
});
