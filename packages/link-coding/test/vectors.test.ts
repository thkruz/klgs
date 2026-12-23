// Regenerates vectors/coding.json and compares. UPDATE_VECTORS=1 rewrites the file.
import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { bchEncode, encodeCadu, encodeCltu, rsEncode, tcRandomize, tmRandomize, type RsOptions } from '../src/index';
import { hex, randomBytes, seeded, unhex } from './helpers';

type Options = Record<string, string | number | boolean>;
const OPS: Record<string, (input: Uint8Array, options: Options) => Uint8Array> = {
  tmRandomize: (input, options) => tmRandomize(input, options.kind as 'long' | 'legacy'),
  tcRandomize: (input) => tcRandomize(input),
  rsEncode: (input, options) => rsEncode(input, options as RsOptions),
  encodeCadu: (input, options) => encodeCadu(input, options as RsOptions),
  bchEncode: (input) => bchEncode(input),
  encodeCltu: (input, options) => encodeCltu(input, options),
};

function build() {
  const random = seeded(2026);
  const vector = (name: string, op: string, input: Uint8Array, source: string, options: Options = {}) => ({
    name,
    op,
    options,
    in: hex(input),
    out: hex(OPS[op](input, options)),
    source,
  });
  const cases = [
    vector('tm-randomizer-long', 'tmRandomize', new Uint8Array(5), '131.0 section 10.4', { kind: 'long' }),
    vector('tm-randomizer-legacy', 'tmRandomize', new Uint8Array(5), '131.0 section 10.4', { kind: 'legacy' }),
    vector('tc-randomizer', 'tcRandomize', new Uint8Array(5), '231.0 section 6.2'),
    vector('rs-e16-i1', 'rsEncode', randomBytes(223, random), 'own code', { e: 16, interleave: 1 }),
    vector('rs-e16-i1-shortened', 'rsEncode', randomBytes(40, random), 'own code', { e: 16, interleave: 1 }),
    vector('rs-e16-i5', 'rsEncode', randomBytes(1115, random), 'own code', { e: 16, interleave: 5 }),
    vector('cadu-1115-i5', 'encodeCadu', randomBytes(1115, random), 'own code', { e: 16, interleave: 5 }),
    vector('bch-zeros', 'bchEncode', new Uint8Array(7), '231.0 section 3.2'),
    vector('bch-random', 'bchEncode', randomBytes(7, random), 'own code'),
  ];
  for (const length of [1, 7, 8, 20, 64]) {
    const frame = randomBytes(length, random);
    for (const randomize of [false, true]) {
      const name = `cltu-${length}${randomize ? '-randomized' : ''}`;
      cases.push(vector(name, 'encodeCltu', frame, 'own code', { randomize }));
    }
  }
  return cases;
}

const FILE = new URL('../vectors/coding.json', import.meta.url);

describe('vectors', () => {
  it('coding.json matches what the package produces', () => {
    const cases = build();
    if (process.env.UPDATE_VECTORS) writeFileSync(FILE, `${JSON.stringify(cases, null, 2)}\n`);
    const stored = JSON.parse(readFileSync(FILE, 'utf8')) as typeof cases;
    expect(stored).toEqual(cases);
    for (const c of stored) expect(hex(OPS[c.op](unhex(c.in), c.options)), c.name).toBe(c.out);
  });
});
