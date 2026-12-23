import { describe, expect, it } from 'vitest';
import { tcRandomize, tmRandomize } from '../src/index';
import { hex, randomBytes, seeded } from './helpers';

describe('randomizers', () => {
  it('TM long sequence starts with the 40 bits of 131.0 section 10.4', () => {
    expect(hex(tmRandomize(new Uint8Array(5)))).toBe('1c71b91ba9');
  });
  it('TM legacy sequence starts with the 40 bits of 131.0 section 10.4', () => {
    expect(hex(tmRandomize(new Uint8Array(5), 'legacy'))).toBe('ff480ec09a');
  });
  it('TC sequence starts with the 40 bits of 231.0 section 6.2', () => {
    expect(hex(tcRandomize(new Uint8Array(5)))).toBe('ff399e5a68');
  });
  it('repeats after the stated number of bits', () => {
    const long = tmRandomize(new Uint8Array(2 * 131071));
    expect(long.subarray(131071)).toEqual(long.subarray(0, 131071));
    for (const out of [tcRandomize(new Uint8Array(510)), tmRandomize(new Uint8Array(510), 'legacy')]) {
      expect(out.subarray(255)).toEqual(out.subarray(0, 255));
    }
  });
  it('is its own inverse', () => {
    const data = randomBytes(2000, seeded(1));
    expect(tmRandomize(tmRandomize(data))).toEqual(data);
    expect(tmRandomize(tmRandomize(data, 'legacy'), 'legacy')).toEqual(data);
    expect(tcRandomize(tcRandomize(data))).toEqual(data);
  });
});
