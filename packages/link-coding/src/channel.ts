import { LinkCodingError } from './errors';

/**
 * Binary symmetric channel: each bit flips with the given probability. `random` returns values in [0, 1).
 * The gaps between errors are drawn directly, so the cost follows the number of errors.
 */
export function flipBits(bytes: Uint8Array, probability: number, random: () => number): Uint8Array {
  if (!(probability >= 0 && probability <= 1)) throw new LinkCodingError('parameter', 'probability must be 0 to 1');
  const out = bytes.slice();
  if (probability === 0) return out;
  const scale = Math.log1p(-probability);
  const bits = out.length * 8;
  const gap = () => (probability === 1 ? 0 : Math.floor(Math.log1p(-random()) / scale));
  for (let bit = gap(); bit < bits; bit += 1 + gap()) out[Math.floor(bit / 8)] ^= 0x80 >> (bit % 8);
  return out;
}

/** Complementary error function with small relative error far into the tail. */
function erfc(x: number): number {
  if (x < 2) {
    // Maclaurin series of erf.
    let term = x;
    let sum = x;
    for (let n = 1; n < 60; n++) {
      term *= (-x * x) / n;
      sum += term / (2 * n + 1);
    }
    return 1 - (2 / Math.sqrt(Math.PI)) * sum;
  }
  // Continued fraction, evaluated from the far end.
  let tail = x;
  for (let n = 80; n > 0; n--) tail = x + n / 2 / tail;
  return Math.exp(-x * x) / Math.sqrt(Math.PI) / tail;
}

/** Channel symbol error probability of BPSK: Q(sqrt(2 R Eb/N0)). */
export function bpskSymbolErrorRate(ebN0Db: number, codeRate: number): number {
  return 0.5 * erfc(Math.sqrt(codeRate * 10 ** (ebN0Db / 10)));
}
