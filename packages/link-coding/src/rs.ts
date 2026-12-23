import { LinkCodingError } from './errors';

export type RsE = 8 | 16;
export type RsInterleave = 1 | 2 | 3 | 4 | 5 | 8;
export interface RsOptions {
  /** Correctable symbols per codeword: 16 is (255,223), 8 is (255,239). Default 16. */
  e?: RsE;
  /** Interleaving depth. Default 1. */
  interleave?: RsInterleave;
}
export interface RsDecoded {
  ok: boolean;
  /** The information octets; empty when not ok, so nothing unchecked goes up. */
  data: Uint8Array;
  /** Symbols corrected over all codewords. */
  corrected: number;
}

// 131.0 section 5.3.3: F(x) = x^8 + x^7 + x^2 + x + 1.
const EXP = new Uint8Array(510);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = EXP[i + 255] = x;
  LOG[x] = i;
  x <<= 1;
  if (x & 0x100) x ^= 0x187;
}
const mul = (a: number, b: number): number => (a && b ? EXP[LOG[a] + LOG[b]] : 0);
const alpha = (power: number): number => EXP[((power % 255) + 255) % 255];

// 131.0 section 5.3.9 and annex F: rows of the matrices between conventional (u7..u0) and dual basis (z0..z7).
const TO_DUAL_ROWS = [0x8d, 0xef, 0xec, 0x86, 0xfa, 0x99, 0xaf, 0x7b];
const FROM_DUAL_ROWS = [0xc5, 0x42, 0x2e, 0xfd, 0xf0, 0x79, 0xac, 0xcc];
function transform(rows: readonly number[]): Uint8Array {
  return Uint8Array.from({ length: 256 }, (_, v) => rows.reduce((acc, row, i) => (v & (0x80 >> i) ? acc ^ row : acc), 0));
}
const TO_DUAL = transform(TO_DUAL_ROWS);
const FROM_DUAL = transform(FROM_DUAL_ROWS);

interface Code {
  e: number;
  k: number;
  /** Power of alpha^11 at the first root (section 5.3.4). */
  first: number;
  /** Multiply-by-coefficient table per register stage of the encoder. */
  generator: Uint8Array[];
  /** Multiply-by-root table per syndrome. */
  roots: Uint8Array[];
}

const times = (factor: number): Uint8Array => Uint8Array.from({ length: 256 }, (_, v) => mul(v, factor));

function buildCode(e: number): Code {
  const first = 128 - e;
  const roots = Array.from({ length: 2 * e }, (_, i) => alpha(11 * (first + i)));
  // g(x), highest power first.
  let g = [1];
  for (const root of roots) g = [...g, 0].map((c, i) => c ^ (i ? mul(g[i - 1], root) : 0));
  return { e, k: 255 - 2 * e, first, generator: g.slice(1).map(times), roots: roots.map(times) };
}

const codes = new Map<number, Code>();

function parameters(options: RsOptions): { code: Code; depth: number } {
  const e = options.e ?? 16;
  const depth = options.interleave ?? 1;
  if (e !== 8 && e !== 16) throw new LinkCodingError('parameter', `E must be 8 or 16, not ${e}`);
  if (![1, 2, 3, 4, 5, 8].includes(depth)) throw new LinkCodingError('parameter', `interleave depth ${depth} is not allowed`);
  let code = codes.get(e);
  if (!code) codes.set(e, (code = buildCode(e)));
  return { code, depth };
}

/**
 * Encode into a codeblock: the data followed by 2E x I check octets. Data shorter than k x I is shortened by
 * virtual fill, which must keep the length a multiple of I (section 5.3.7).
 */
export function rsEncode(data: Uint8Array, options: RsOptions = {}): Uint8Array {
  const { code, depth } = parameters(options);
  const symbols = data.length / depth;
  if (!Number.isInteger(symbols) || symbols < 1 || symbols > code.k) {
    throw new LinkCodingError('length', `data length ${data.length} must be a multiple of ${depth} up to ${code.k * depth}`);
  }
  const checks = 2 * code.e;
  const out = new Uint8Array(data.length + checks * depth);
  out.set(data);
  const register = new Uint8Array(checks);
  for (let word = 0; word < depth; word++) {
    register.fill(0);
    for (let i = word; i < data.length; i += depth) {
      const feedback = FROM_DUAL[data[i]] ^ register[0];
      for (let j = 0; j < checks - 1; j++) register[j] = register[j + 1] ^ code.generator[j][feedback];
      register[checks - 1] = code.generator[checks - 1][feedback];
    }
    for (let j = 0; j < checks; j++) out[data.length + j * depth + word] = TO_DUAL[register[j]];
  }
  return out;
}

function syndromes(code: Code, word: Uint8Array): Uint8Array {
  const out = new Uint8Array(code.roots.length);
  for (let i = 0; i < out.length; i++) {
    const table = code.roots[i];
    let s = 0;
    for (let j = 0; j < word.length; j++) s = table[s] ^ word[j];
    out[i] = s;
  }
  return out;
}

/** Correct a conventional-basis codeword in place. Returns the symbols corrected, or -1 if it cannot. */
function correct(code: Code, word: Uint8Array): number {
  const s = syndromes(code, word);
  if (s.every((v) => v === 0)) return 0;
  const n = s.length;
  // Berlekamp-Massey: the shortest register (error locator) that produces the syndromes.
  let locator = new Uint8Array(n + 1);
  let previous = new Uint8Array(n + 1);
  locator[0] = previous[0] = 1;
  let length = 0;
  let gap = 1;
  let previousDelta = 1;
  for (let r = 0; r < n; r++) {
    let delta = s[r];
    for (let i = 1; i <= length; i++) delta ^= mul(locator[i], s[r - i]);
    if (delta === 0) {
      gap++;
      continue;
    }
    const scale = mul(delta, EXP[255 - LOG[previousDelta]]);
    const next = locator.slice();
    for (let i = gap; i <= n; i++) next[i] ^= mul(scale, previous[i - gap]);
    if (2 * length <= r) {
      length = r + 1 - length;
      previous = locator;
      previousDelta = delta;
      gap = 1;
    } else {
      gap++;
    }
    locator = next;
  }
  if (length > code.e) return -1;

  const omega = new Uint8Array(n);
  for (let i = 0; i < n; i++) for (let j = 0; j <= Math.min(i, length); j++) omega[i] ^= mul(locator[j], s[i - j]);

  // Only transmitted positions are searched: a root in the virtual fill means the word cannot be corrected.
  const errors: { index: number; value: number }[] = [];
  for (let degree = 0; degree < word.length && errors.length < length; degree++) {
    const inverse = -11 * degree;
    let at = 0;
    for (let i = 0; i <= length; i++) at ^= mul(locator[i], alpha(inverse * i));
    if (at !== 0) continue;
    let top = 0;
    for (let i = 0; i < n; i++) top ^= mul(omega[i], alpha(inverse * i));
    let slope = 0;
    for (let i = 1; i <= length; i += 2) slope ^= mul(locator[i], alpha(inverse * (i - 1)));
    if (slope === 0 || top === 0) return -1;
    const value = alpha(11 * degree * (1 - code.first) + LOG[top] - LOG[slope]);
    errors.push({ index: word.length - 1 - degree, value });
  }
  if (errors.length !== length) return -1;
  for (const { index, value } of errors) word[index] ^= value;
  return syndromes(code, word).every((v) => v === 0) ? errors.length : -1;
}

/** Errors-only decoding of each interleaved codeword. ok only when every one is a valid codeword afterwards. */
export function rsDecode(block: Uint8Array, options: RsOptions = {}): RsDecoded {
  const { code, depth } = parameters(options);
  const n = block.length / depth;
  const checks = 2 * code.e;
  if (!Number.isInteger(n) || n <= checks || n > 255) {
    throw new LinkCodingError('length', `codeblock length ${block.length} does not fit E=${code.e}, I=${depth}`);
  }
  const data = block.slice(0, (n - checks) * depth);
  const word = new Uint8Array(n);
  let corrected = 0;
  for (let w = 0; w < depth; w++) {
    for (let i = 0; i < n; i++) word[i] = FROM_DUAL[block[i * depth + w]];
    const count = correct(code, word);
    if (count < 0) return { ok: false, data: new Uint8Array(0), corrected: 0 };
    if (count > 0) {
      corrected += count;
      for (let i = 0; i < n - checks; i++) data[i * depth + w] = TO_DUAL[word[i]];
    }
  }
  return { ok: true, data, corrected };
}
