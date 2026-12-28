import { describe, expect, it } from 'vitest';
import { bchDecode, bchEncode, decodeCltu, encodeCltu, LinkCodingError, tcRandomize } from '../src/index';
import { hex, randomBytes, seeded, unhex } from './helpers';

// Polynomial long division on the 63-bit word, independent of the shift register in the source.
function slowParity(info: Uint8Array): number {
  let value = BigInt(`0x${hex(info)}`) << 7n;
  for (let i = 62; i >= 7; i--) if ((value >> BigInt(i)) & 1n) value ^= 0b11000101n << BigInt(i - 7);
  return Number(value);
}
const flip = (bytes: Uint8Array, ...bits: number[]) => {
  const out = bytes.slice();
  for (const bit of bits) out[bit >> 3] ^= 0x80 >> (bit & 7);
  return out;
};

describe('BCH (63,56) (231.0 section 3)', () => {
  const info = randomBytes(7, seeded(2));
  const word = bchEncode(info);

  it('places the complemented parity and a zero filler bit', () => {
    const random = seeded(4);
    for (let i = 0; i < 200; i++) {
      const data = randomBytes(7, random);
      expect(bchEncode(data)[7]).toBe((~slowParity(data) & 0x7f) << 1);
    }
  });
  it('corrects every single error in SEC mode and ignores the filler bit', () => {
    for (let bit = 0; bit < 63; bit++) expect(bchDecode(flip(word, bit))).toEqual({ ok: true, data: info, correctedBits: 1 });
    expect(bchDecode(flip(word, 63))).toEqual({ ok: true, data: info, correctedBits: 0 });
  });
  it('rejects every double error in both modes', () => {
    for (let a = 0; a < 63; a++) {
      for (let b = a + 1; b < 63; b++) {
        expect(bchDecode(flip(word, a, b), 'sec').ok).toBe(false);
        expect(bchDecode(flip(word, a, b), 'ted').ok).toBe(false);
      }
    }
  });
  it('detects one to three errors in TED mode', () => {
    const random = seeded(9);
    for (let i = 0; i < 2000; i++) {
      const bits = new Set<number>();
      while (bits.size < 1 + (i % 3)) bits.add(Math.floor(random() * 63));
      expect(bchDecode(flip(word, ...bits), 'ted').ok).toBe(false);
    }
  });
  it('refuses wrong lengths', () => {
    expect(() => bchEncode(new Uint8Array(6))).toThrow(LinkCodingError);
    expect(() => bchDecode(new Uint8Array(7))).toThrow(LinkCodingError);
  });
});

describe('CLTU (231.0 section 5)', () => {
  it('recognizes a rejected word with four tail bit errors but rejects five', () => {
    const cltu = encodeCltu(Uint8Array.of(1));
    const firstTailByte = cltu.length - 8;
    cltu[firstTailByte] ^= 0x0f;
    expect(decodeCltu(cltu, { mode: 'ted' })).toMatchObject({ codewords: 1, ended: 'tail' });
    cltu[firstTailByte] ^= 0x10;
    expect(decodeCltu(cltu, { mode: 'ted' })).toMatchObject({ codewords: 1, ended: 'reject' });
  });

  it('is start sequence, codewords with 0x55 fill, tail sequence', () => {
    const cltu = encodeCltu(unhex('0102030405060708'));
    expect(cltu.length).toBe(2 + 16 + 8);
    expect(hex(cltu.subarray(0, 2))).toBe('eb90');
    expect(hex(cltu.subarray(10, 17))).toBe('08555555555555');
    expect(hex(cltu.subarray(18))).toBe('c5c5c5c5c5c5c579');
  });
  it('randomizes the frame but not the fill', () => {
    const cltu = encodeCltu(new Uint8Array(3), { randomize: true });
    expect(hex(cltu.subarray(2, 9))).toBe('ff399e55555555');
  });
  it('round trips over many lengths, with and without the randomizer', () => {
    const random = seeded(12);
    for (let length = 1; length <= 1024; length += length < 30 ? 1 : 71) {
      const frame = randomBytes(length, random);
      for (const randomize of [false, true]) {
        const out = decodeCltu(encodeCltu(frame, { randomize }), { randomize });
        expect(out).toMatchObject({ start: 0, correctedBits: 0, codewords: Math.ceil(length / 7), ended: 'tail' });
        expect(out.frameBytes.subarray(0, length)).toEqual(frame);
        expect(out.frameBytes.length).toBe(7 * out.codewords);
        const fill = out.frameBytes.subarray(length);
        expect(randomize ? tcRandomize(out.frameBytes).subarray(length) : fill).toEqual(new Uint8Array(fill.length).fill(0x55));
      }
    }
  });
  const frame = randomBytes(20, seeded(13));
  const cltu = encodeCltu(frame);

  it('allows one start sequence error only in SEC mode', () => {
    expect(decodeCltu(flip(cltu, 3))).toMatchObject({ start: 0, codewords: 3 });
    expect(decodeCltu(flip(cltu, 3), { mode: 'ted' }).start).toBe(-1);
    expect(decodeCltu(flip(cltu, 3, 9))).toMatchObject({ start: -1, codewords: 0, ended: 'end' });
  });
  it('finds a start sequence at any bit offset after an idle pattern', () => {
    const shifted = new Uint8Array(cltu.length + 3);
    for (let i = 0; i < 19; i++) shifted[i >> 3] |= (i & 1) << (7 - (i & 7));
    for (let i = 0; i < 8 * cltu.length; i++) {
      shifted[(i + 19) >> 3] |= ((cltu[i >> 3] >> (7 - (i & 7))) & 1) << (7 - ((i + 19) & 7));
    }
    const out = decodeCltu(shifted);
    expect(out).toMatchObject({ start: 19, codewords: 3, ended: 'tail' });
    expect(out.frameBytes.subarray(0, 20)).toEqual(frame);
  });
  it('counts corrected bits, and stops at a rejected codeword', () => {
    expect(decodeCltu(flip(cltu, 20, 90))).toMatchObject({ correctedBits: 2, codewords: 3 });
    expect(decodeCltu(flip(cltu, 20), { mode: 'ted' })).toMatchObject({ codewords: 0, ended: 'reject' });
    const out = decodeCltu(flip(cltu, 90, 91));
    expect(out).toMatchObject({ codewords: 1, ended: 'reject' });
    expect(out.frameBytes).toEqual(frame.subarray(0, 7));
  });
  it('never returns a partial codeword from truncated input', () => {
    for (let length = 0; length < cltu.length; length++) {
      const out = decodeCltu(cltu.subarray(0, length));
      expect(out.codewords).toBe(length < 2 ? 0 : Math.min(3, Math.floor((length - 2) / 8)));
      expect(out.ended).toBe('end');
    }
  });
  it('refuses an empty frame', () => {
    expect(() => encodeCltu(new Uint8Array(0))).toThrow(LinkCodingError);
  });
});
