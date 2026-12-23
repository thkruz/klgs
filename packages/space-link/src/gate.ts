import type { Direction } from './link';

/** dB per e-fold of the odds around the decoder threshold: coded links go from useless to clean within about 2 dB. */
const SPREAD_DB = 0.25;

/** Chance that one frame arrives: one half at the required Eb/N0, 98 percent 1 dB above it, 2 percent 1 dB below. */
export const frameChance = (d: Pick<Direction, 'marginDb'> | null): number => (d ? 1 / (1 + Math.exp(-d.marginDb / SPREAD_DB)) : 0);

/** Repeatable numbers from 0 up to 1 (mulberry32), started from a text such as the mission id. */
export function seededRandom(seed: string): () => number {
  let a = 2166136261;
  for (const ch of seed) a = Math.imul(a ^ ch.codePointAt(0)!, 16777619);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
