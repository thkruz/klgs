import { LinkCodingError } from './errors';

export type ConvRate = '1/2' | '2/3' | '3/4' | '5/6' | '7/8';
export interface ConvOptions {
  /** Default '1/2'. */
  rate?: ConvRate;
}
export interface ViterbiOptions extends ConvOptions {
  /** The last six input bits were zeros, so the path ends in state zero. */
  terminated?: boolean;
}

// 131.0 section 4.4.2, table 4-1: [pattern for C1, pattern for C2], 1 = sent.
const PATTERNS: Record<ConvRate, readonly [string, string]> = {
  '1/2': ['1', '1'],
  '2/3': ['10', '11'],
  '3/4': ['101', '110'],
  '5/6': ['10101', '11010'],
  '7/8': ['1000101', '1111010'],
};
// Section 4.3.1: connection vectors, the left bit on the newest input.
const G1 = 0o171;
const G2 = 0o133;
const STATES = 64;

function parity(v: number): number {
  let p = v ^ (v >> 4);
  p ^= p >> 2;
  return (p ^ (p >> 1)) & 1;
}

function code(rate: ConvRate): { c1: boolean[]; c2: boolean[]; outputs: Uint8Array } {
  if (!Object.hasOwn(PATTERNS, rate)) throw new LinkCodingError('parameter', `unknown code rate ${rate}`);
  // G2 is inverted only in the basic code (section 4.3.1), not in the punctured ones (4.4.1).
  const invert = rate === '1/2' ? 1 : 0;
  // Indexed by the seven-bit register (input bit on top): C1 in bit 1, C2 in bit 0.
  const outputs = Uint8Array.from({ length: 2 * STATES }, (_, reg) => (parity(reg & G1) << 1) | (parity(reg & G2) ^ invert));
  const [a, b] = PATTERNS[rate];
  return { c1: [...a].map((c) => c === '1'), c2: [...b].map((c) => c === '1'), outputs };
}

/** Encode bits (one per element, 0 or 1) from the zero state into channel symbols C1, C2, ... */
export function convEncode(bits: Uint8Array, options: ConvOptions = {}): Uint8Array {
  const { c1, c2, outputs } = code(options.rate ?? '1/2');
  const out: number[] = [];
  let state = 0;
  for (let t = 0; t < bits.length; t++) {
    if (bits[t] > 1) throw new LinkCodingError('parameter', 'bits must be 0 or 1');
    const reg = (bits[t] << 6) | state;
    if (c1[t % c1.length]) out.push(outputs[reg] >> 1);
    if (c2[t % c2.length]) out.push(outputs[reg] & 1);
    state = reg >> 1;
  }
  return Uint8Array.from(out);
}

/** Maximum likelihood path. soft[i] > 0 means a one, its size the confidence, 0 an erasure. */
function viterbi(soft: ArrayLike<number>, options: ViterbiOptions): Uint8Array {
  const { c1, c2, outputs } = code(options.rate ?? '1/2');
  // Undo the puncturing: a symbol that was not sent is an erasure.
  const first: number[] = [];
  const second: number[] = [];
  for (let t = 0, i = 0; i < soft.length; t++) {
    const a = c1[t % c1.length];
    const b = c2[t % c2.length];
    if (i + Number(a) + Number(b) > soft.length) throw new LinkCodingError('length', 'symbol count does not end on a bit');
    first.push(a ? soft[i++] : 0);
    second.push(b ? soft[i++] : 0);
  }
  const steps = first.length;
  let metric = new Float64Array(STATES).fill(-Infinity);
  let next = new Float64Array(STATES);
  metric[0] = 0;
  const survivors = new Uint8Array(steps * STATES);
  const branch = new Float64Array(4);
  for (let t = 0; t < steps; t++) {
    for (let v = 0; v < 4; v++) branch[v] = (v & 2 ? first[t] : -first[t]) + (v & 1 ? second[t] : -second[t]);
    for (let state = 0; state < STATES; state++) {
      // The new state holds the input bit on top; its two predecessors differ in the oldest bit.
      const input = state >> 5;
      const low = (state << 1) & (STATES - 1);
      const a = metric[low] + branch[outputs[(input << 6) | low]];
      const b = metric[low | 1] + branch[outputs[(input << 6) | low | 1]];
      next[state] = Math.max(a, b);
      survivors[t * STATES + state] = b > a ? 1 : 0;
    }
    [metric, next] = [next, metric];
  }
  let state = 0;
  if (!options.terminated) for (let s = 1; s < STATES; s++) if (metric[s] > metric[state]) state = s;
  const bits = new Uint8Array(steps);
  for (let t = steps - 1; t >= 0; t--) {
    bits[t] = state >> 5;
    state = ((state << 1) & (STATES - 1)) | survivors[t * STATES + state];
  }
  return bits;
}

/** Hard decision decoding of symbols that are 0 or 1. */
export function viterbiDecodeHard(symbols: Uint8Array, options: ViterbiOptions = {}): Uint8Array {
  return viterbi(
    Array.from(symbols, (s) => {
      if (s > 1) throw new LinkCodingError('parameter', 'symbols must be 0 or 1');
      return s ? 1 : -1;
    }),
    options,
  );
}

/** Soft decision decoding: positive for a one, negative for a zero, 0 for unknown. */
export function viterbiDecodeSoft(symbols: ArrayLike<number>, options: ViterbiOptions = {}): Uint8Array {
  for (let i = 0; i < symbols.length; i++) {
    if (!Number.isFinite(symbols[i])) throw new LinkCodingError('parameter', 'soft symbols must be finite');
  }
  return viterbi(symbols, options);
}
