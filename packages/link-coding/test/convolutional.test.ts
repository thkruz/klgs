import { describe, expect, it } from 'vitest';
import { convEncode, LinkCodingError, viterbiDecodeHard, viterbiDecodeSoft, type ConvRate } from '../src/index';
import { seeded } from './helpers';

const RATES: ConvRate[] = ['1/2', '2/3', '3/4', '5/6', '7/8'];
const message = (length: number, random: () => number) =>
  Uint8Array.from({ length }, (_, i) => (i < length - 6 && random() < 0.5 ? 1 : 0));

describe('convolutional code (131.0 section 4)', () => {
  it('impulse response gives G1 = 1111001 and inverted G2 = 1011011', () => {
    const out = [...convEncode(Uint8Array.of(1, 0, 0, 0, 0, 0, 0))];
    expect(out.filter((_, i) => i % 2 === 0).join('')).toBe('1111001');
    expect(out.filter((_, i) => i % 2 === 1).join('')).toBe('0100100');
  });
  it.each([
    ['2/3', 'a0 b0 b1'],
    ['3/4', 'a0 b0 b1 a2'],
    ['5/6', 'a0 b0 b1 a2 b3 a4'],
    ['7/8', 'a0 b0 b1 b2 b3 a4 b5 a6'],
  ] as const)('rate %s sends the symbols of table 4-1, without inversion', (rate, order) => {
    const bits = Uint8Array.of(1, 1, 0, 1, 0, 0, 1);
    const full = convEncode(bits);
    const expected = order.split(' ').map((s) => {
      const t = Number(s.slice(1));
      return s[0] === 'a' ? full[2 * t] : full[2 * t + 1] ^ 1;
    });
    const period = Number(rate[0]);
    expect([...convEncode(bits.subarray(0, period), { rate })]).toEqual(expected);
  });
  it.each(RATES)('rate %s round trips over many lengths, hard and soft', (rate) => {
    const random = seeded(5);
    for (const length of [7, 8, 13, 64, 257, 1000]) {
      const bits = message(length, random);
      const symbols = convEncode(bits, { rate });
      expect(viterbiDecodeHard(symbols, { rate, terminated: true })).toEqual(bits);
      const soft = Float32Array.from(symbols, (s) => (s ? 1 : -1));
      expect(viterbiDecodeSoft(soft, { rate, terminated: true })).toEqual(bits);
    }
  });
  it('hard decisions correct scattered symbol errors', () => {
    const bits = message(2000, seeded(6));
    const symbols = convEncode(bits);
    for (let i = 5; i < symbols.length; i += 40) symbols[i] ^= 1;
    expect(viterbiDecodeHard(symbols)).toEqual(bits);
  });
  it('soft decisions beat hard decisions on a noisy channel', () => {
    const random = seeded(8);
    const bits = message(5000, random);
    const soft = Float64Array.from(convEncode(bits), (s) => {
      const noise = Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
      return (s ? 1 : -1) + 0.75 * noise;
    });
    const count = (out: Uint8Array) => out.filter((v, i) => v !== bits[i]).length;
    const hard = count(viterbiDecodeHard(Uint8Array.from(soft, (v) => (v > 0 ? 1 : 0))));
    expect(count(viterbiDecodeSoft(soft))).toBeLessThan(hard / 4);
  });
  it('refuses malformed input', () => {
    expect(() => convEncode(Uint8Array.of(2))).toThrow(LinkCodingError);
    expect(() => convEncode(Uint8Array.of(1), { rate: '4/5' as ConvRate })).toThrow(LinkCodingError);
    expect(() => viterbiDecodeHard(Uint8Array.of(1))).toThrow(LinkCodingError);
    expect(() => viterbiDecodeHard(Uint8Array.of(2, 0))).toThrow(LinkCodingError);
    expect(() => viterbiDecodeSoft([NaN, 0])).toThrow(LinkCodingError);
  });
});
