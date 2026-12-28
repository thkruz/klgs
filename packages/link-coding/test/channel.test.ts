import { describe, expect, it } from 'vitest';
import { bpskSymbolErrorRate, flipBits, LinkCodingError } from '../src/index';
import { seeded } from './helpers';

/** Q(x) by Simpson integration of the Gaussian density, independent of the source. */
function q(x: number): number {
  const steps = 4000;
  const h = 12 / steps;
  let sum = 0;
  for (let i = 0; i <= steps; i++) {
    const t = x + i * h;
    sum += (i === 0 || i === steps ? 1 : i % 2 ? 4 : 2) * Math.exp((-t * t) / 2);
  }
  return (sum * h) / 3 / Math.sqrt(2 * Math.PI);
}
const ones = (bytes: Uint8Array) => bytes.reduce((n, v) => n + v.toString(2).split('1').length - 1, 0);

describe('channel', () => {
  it('BPSK symbol error rate matches Q(sqrt(2 R Eb/N0)) from -10 to 15 dB', () => {
    for (const rate of [0.5, 223 / 255, 56 / 64, 1]) {
      for (let db = -10; db <= 15; db += 0.5) {
        const expected = q(Math.sqrt(2 * rate * 10 ** (db / 10)));
        expect(Math.abs(bpskSymbolErrorRate(db, rate) / expected - 1)).toBeLessThan(1e-6);
      }
    }
  });
  it('flips about the requested fraction and leaves the input alone', () => {
    const data = new Uint8Array(100_000);
    for (const p of [0.001, 0.05, 0.5]) {
      const out = flipBits(data, p, seeded(14));
      expect(Math.abs(ones(out) / 800_000 / p - 1)).toBeLessThan(0.1);
    }
    expect(ones(data)).toBe(0);
  });
  it('handles the ends of the range', () => {
    const data = Uint8Array.of(0x0f, 0xf0);
    expect(flipBits(data, 0, seeded(1))).toEqual(data);
    expect(flipBits(data, 1, seeded(1))).toEqual(Uint8Array.of(0xf0, 0x0f));
    expect(flipBits(data, 1e-12, () => 0.999999)).toEqual(data);
    // Invalid inputs must fail before drawing a gap. A negative probability
    // can otherwise make the bit index run backwards indefinitely.
    const unexpectedDraw = (): never => { throw new Error('unexpected random draw'); };
    for (const p of [-0.1, 1.1, NaN]) {
      const invalid = () => flipBits(data, p, unexpectedDraw);
      expect(invalid).toThrow(LinkCodingError);
      expect(invalid).toThrow(expect.objectContaining({ code: 'parameter', message: expect.stringContaining('probability') }));
    }
  });
});
