export type TmRandomizer = 'long' | 'legacy';

/** One period of a linear recurrence a[n + degree] = sum of a[n + tap], starting from the seed bits. */
function sequence(seed: readonly number[], taps: readonly number[]): () => number {
  const state = [...seed];
  return () => {
    const out = state[0];
    let next = 0;
    for (const tap of taps) next ^= state[tap];
    state.shift();
    state.push(next);
    return out;
  };
}

/** The sequence packed into octets. It is read bit by bit, so `period` octets hold exactly eight periods. */
function octets(next: () => number, period: number): Uint8Array {
  const table = new Uint8Array(period);
  for (let i = 0; i < period; i++) for (let b = 0; b < 8; b++) table[i] = (table[i] << 1) | next();
  return table;
}

function exclusiveOr(bytes: Uint8Array, table: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length);
  for (let i = 0, j = 0; i < bytes.length; i++, j = j + 1 === table.length ? 0 : j + 1) out[i] = bytes[i] ^ table[j];
  return out;
}

const tables = new Map<string, Uint8Array>();
function cached(name: string, build: () => Uint8Array): Uint8Array {
  let table = tables.get(name);
  if (!table) tables.set(name, (table = build()));
  return table;
}

// 131.0 section 10.4.1: h(x) = x^17 + x^14 + 1. The first bits out are the initial state read from its right end.
const long = () => octets(sequence([...'00011100011100011'].map(Number), [14, 0]), 131071);
// 131.0 section 10.4.2: h(x) = x^8 + x^7 + x^5 + x^3 + 1, all ones.
const legacy = () => octets(sequence([1, 1, 1, 1, 1, 1, 1, 1], [7, 5, 3, 0]), 255);
// 231.0 section 6.2: h(x) = x^8 + x^6 + x^4 + x^3 + x^2 + x + 1, all ones.
const telecommand = () => octets(sequence([1, 1, 1, 1, 1, 1, 1, 1], [6, 4, 3, 2, 1, 0]), 255);

/** TM pseudo-randomizer from the first bit of a codeblock (131.0 section 10). Applying it twice gives the input. */
export function tmRandomize(bytes: Uint8Array, kind: TmRandomizer = 'long'): Uint8Array {
  return exclusiveOr(bytes, cached(kind, kind === 'long' ? long : legacy));
}

/** TC pseudo-randomizer from the first bit of the frame data (231.0 section 6). Its own inverse. */
export function tcRandomize(bytes: Uint8Array): Uint8Array {
  return exclusiveOr(bytes, cached('tc', telecommand));
}
