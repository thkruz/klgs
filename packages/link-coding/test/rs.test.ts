import { describe, expect, it } from 'vitest';
import { decodeCadu, encodeCadu, findAsm, LinkCodingError, rsDecode, rsEncode, type RsE, type RsInterleave } from '../src/index';
import { hex, randomBytes, seeded } from './helpers';

// Second, slow implementation: bit-serial field arithmetic and matrix products, sharing nothing with the source.
const slowMul = (a: number, b: number): number => {
  let out = 0;
  for (let i = 7; i >= 0; i--) {
    out <<= 1;
    if (out & 0x100) out ^= 0x187; // 131.0 section 5.3.3
    if ((b >> i) & 1) out ^= a;
  }
  return out;
};
const power = (n: number): number => {
  let out = 1;
  for (let i = 0; i < n % 255; i++) out = slowMul(out, 2);
  return out;
};
// Annex F matrices, row by row as printed.
const T = ['10001101', '11101111', '11101100', '10000110', '11111010', '10011001', '10101111', '01111011'];
const T_INVERSE = ['11000101', '01000010', '00101110', '11111101', '11110000', '01111001', '10101100', '11001100'];
const product = (vector: number, matrix: string[]): number => {
  let out = 0;
  for (let column = 0; column < 8; column++) {
    let bit = 0;
    for (let row = 0; row < 8; row++) bit ^= ((vector >> (7 - row)) & 1) & Number(matrix[row][column]);
    out = (out << 1) | bit;
  }
  return out;
};
const slowGenerator = (e: number): number[] => {
  let g = [1];
  for (let j = 128 - e; j <= 127 + e; j++) {
    const root = power(11 * j);
    g = [...g, 0].map((c, i) => c ^ (i ? slowMul(g[i - 1], root) : 0));
  }
  return g;
};
function slowEncode(data: Uint8Array, e: number, depth: number): Uint8Array {
  const g = slowGenerator(e);
  const out = new Uint8Array(data.length + 2 * e * depth);
  out.set(data);
  for (let w = 0; w < depth; w++) {
    const word = [...data.filter((_, i) => i % depth === w)].map((z) => product(z, T_INVERSE));
    const work = [...word, ...new Array<number>(2 * e).fill(0)];
    for (let i = 0; i < word.length; i++) {
      const factor = work[i];
      for (let j = 1; j < g.length; j++) work[i + j] ^= slowMul(g[j], factor);
    }
    work.slice(word.length).forEach((u, j) => (out[data.length + j * depth + w] = product(u, T)));
  }
  return out;
}

const spread = (length: number, count: number, random: () => number): number[] => {
  const at = new Set<number>();
  while (at.size < count) at.add(Math.floor(random() * length));
  return [...at];
};
/** Damage `count` symbols of codeword `word`. */
function damage(block: Uint8Array, depth: number, word: number, count: number, random: () => number): void {
  for (const i of spread(block.length / depth, count, random)) block[i * depth + word] ^= 1 + Math.floor(random() * 255);
}

describe('dual basis (131.0 annex F)', () => {
  it('matrices are inverses and give the worked example', () => {
    for (let v = 0; v < 256; v++) expect(product(product(v, T), T_INVERSE)).toBe(v);
    expect(product(0b10111001, T_INVERSE)).toBe(0b00101010);
  });
});

describe('Reed-Solomon', () => {
  // 131.0 annex G: coefficients G0..GE as powers of alpha, mirrored.
  it.each([
    [16, [0, 249, 59, 66, 4, 43, 126, 251, 97, 30, 3, 213, 50, 66, 170, 5, 24]],
    [8, [0, 30, 230, 49, 235, 129, 81, 76, 173]],
  ])('the generator polynomial for E=%i matches annex G', (e, powers) => {
    const g = slowGenerator(e);
    expect(g.slice(0, e + 1)).toEqual(powers.map(power));
    expect([...g].reverse()).toEqual(g);
  });

  it.each([16, 8] as const)('agrees with the slow encoder for E=%i at every depth, full and shortened', (e) => {
    const random = seeded(e);
    for (const depth of [1, 2, 3, 4, 5, 8] as const) {
      for (const symbols of [1, 37, 255 - 2 * e]) {
        const data = randomBytes(symbols * depth, random);
        expect(hex(rsEncode(data, { e, interleave: depth }))).toBe(hex(slowEncode(data, e, depth)));
      }
    }
  });

  it('corrects up to E symbols in every codeword', () => {
    const random = seeded(7);
    for (let trial = 0; trial < 300; trial++) {
      const e: RsE = trial % 2 ? 16 : 8;
      const interleave = ([1, 2, 3, 4, 5, 8] as const)[trial % 6];
      const symbols = 1 + Math.floor(random() * (255 - 2 * e));
      const data = randomBytes(symbols * interleave, random);
      const block = rsEncode(data, { e, interleave });
      let total = 0;
      for (let w = 0; w < interleave; w++) {
        const count = trial % 3 ? e : Math.floor(random() * e);
        damage(block, interleave, w, Math.min(count, symbols + 2 * e), random);
        total += Math.min(count, symbols + 2 * e);
      }
      const out = rsDecode(block, { e, interleave });
      expect(out.ok).toBe(true);
      expect(out.corrected).toBe(total);
      expect(out.data).toEqual(data);
    }
  });

  it('refuses a codeword with more than E errors, never returning an unchecked block', () => {
    const random = seeded(11);
    for (let trial = 0; trial < 300; trial++) {
      const e: RsE = trial % 2 ? 16 : 8;
      const data = randomBytes(trial % 3 ? 255 - 2 * e : 40, random);
      const block = rsEncode(data, { e });
      damage(block, 1, 0, e + 1 + Math.floor(random() * 20), random);
      const out = rsDecode(block, { e });
      // A miscorrection to another codeword is possible in the code itself; it must still be a codeword near the input.
      if (out.ok) {
        const other = rsEncode(out.data, { e });
        expect(other.filter((v, i) => v !== block[i]).length).toBeLessThanOrEqual(e);
      } else {
        expect(out).toEqual({ ok: false, data: new Uint8Array(0), corrected: 0 });
      }
    }
  });

  it('refuses wrong parameters and lengths', () => {
    expect(() => rsEncode(new Uint8Array(224))).toThrow(LinkCodingError);
    expect(() => rsEncode(new Uint8Array(0))).toThrow(LinkCodingError);
    expect(() => rsEncode(new Uint8Array(7), { interleave: 5 })).toThrow(LinkCodingError);
    expect(() => rsEncode(new Uint8Array(6), { interleave: 6 as RsInterleave })).toThrow(LinkCodingError);
    expect(() => rsEncode(new Uint8Array(6), { e: 4 as RsE })).toThrow(LinkCodingError);
    expect(() => rsDecode(new Uint8Array(32))).toThrow(LinkCodingError);
    expect(() => rsDecode(new Uint8Array(256))).toThrow(LinkCodingError);
    expect(() => rsDecode(new Uint8Array(101), { interleave: 5 })).toThrow(LinkCodingError);
  });

  // Measure decoder speed on the original code, without mutation coverage counters.
  it.skipIf(process.env.STRYKER_MUTATOR_WORKER !== undefined)('decodes a clean 1275-octet block in under 1 ms', () => {
    const block = rsEncode(randomBytes(1115, seeded(3)), { interleave: 5 });
    let best = Infinity;
    for (let i = 0; i < 200; i++) {
      const before = performance.now();
      rsDecode(block, { interleave: 5 });
      best = Math.min(best, performance.now() - before);
    }
    expect(best).toBeLessThan(1);
  });
});

it('finds a final marker at the error limit and reports sync even without frame data', () => {
  const marker = Uint8Array.of(0x1a, 0xcf, 0xfc, 0x1d);
  expect(decodeCadu(marker)).toMatchObject({ sync: true, ok: false });
  const stream = Uint8Array.of(0, 0x1b, 0xcf, 0xfc, 0x1d);
  expect(findAsm(stream, 1)).toBe(1);
  expect(findAsm(stream, 0)).toBe(-1);
});

describe('CADU', () => {
  const options = { interleave: 5 } as const;
  const frame = randomBytes(1115, seeded(21));
  const cadu = encodeCadu(frame, options);

  it('is the marker followed by the randomized codeblock', () => {
    expect(cadu.length).toBe(1279);
    expect(hex(cadu.subarray(0, 4))).toBe('1acffc1d');
    expect(cadu[4]).toBe(frame[0] ^ 0x1c);
  });
  it('round trips and reports corrected symbols', () => {
    const bad = cadu.slice();
    for (let i = 100; i < 180; i++) bad[i] ^= 0xff; // a burst of 80 octets is 16 symbols per codeword
    expect(decodeCadu(bad, options)).toEqual({ sync: true, ok: true, frame, correctedSymbols: 80 });
    for (let i = 180; i < 185; i++) bad[i] ^= 0xff;
    expect(decodeCadu(bad, options)).toMatchObject({ sync: true, ok: false, correctedSymbols: 0 });
  });
  it('round trips without and with the legacy randomizer', () => {
    for (const randomizer of ['none', 'legacy'] as const) {
      expect(decodeCadu(encodeCadu(frame, { ...options, randomizer }), { ...options, randomizer }).frame).toEqual(frame);
    }
  });
  it('tolerates the set number of marker errors', () => {
    const bad = cadu.slice();
    bad[0] ^= 0x07;
    expect(decodeCadu(bad, options).ok).toBe(true);
    bad[1] ^= 0x01;
    expect(decodeCadu(bad, options).sync).toBe(false);
    expect(decodeCadu(bad, { ...options, maxAsmErrors: 4 }).ok).toBe(true);
    expect(decodeCadu(cadu.map((v, i) => (i ? v : v ^ 1)), { ...options, maxAsmErrors: 0 }).sync).toBe(false);
  });
  it('refuses every truncation', () => {
    for (let length = 0; length < cadu.length; length++) {
      expect(decodeCadu(cadu.subarray(0, length), options).ok).toBe(false);
    }
  });
  it('finds markers in a stream', () => {
    const stream = new Uint8Array(3 + 2 * cadu.length).fill(0x55);
    stream.set(cadu, 3);
    stream.set(cadu, 3 + cadu.length);
    expect(findAsm(stream)).toBe(3);
    expect(findAsm(stream, 3, 4)).toBe(3 + cadu.length);
    expect(findAsm(stream.subarray(0, 6))).toBe(-1);
    expect(decodeCadu(stream.subarray(3), { ...options, frameLength: 1115 }).frame).toEqual(frame);
  });
});
