import type { RandomStream } from './context';

export function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** sfc32 seeded through splitmix32. Simulation only, never for keys. */
export class SeededStream implements RandomStream {
  private a: number;
  private b: number;
  private c: number;
  private d: number;
  private spare: number | null = null;

  constructor(seed: number) {
    let s = seed >>> 0;
    const mix = () => {
      s = (s + 0x9e3779b9) | 0;
      let z = s;
      z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
      z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
      return (z ^ (z >>> 16)) >>> 0;
    };
    this.a = mix();
    this.b = mix();
    this.c = mix();
    this.d = mix();
    for (let i = 0; i < 12; i++) this.next();
  }

  save(): RandomStreamMemory {
    return { a: this.a, b: this.b, c: this.c, d: this.d, spare: this.spare };
  }

  restore(memory: RandomStreamMemory): void {
    ({ a: this.a, b: this.b, c: this.c, d: this.d, spare: this.spare } = memory);
  }

  next(): number {
    const t = (((this.a + this.b) | 0) + this.d) | 0;
    this.d = (this.d + 1) | 0;
    this.a = this.b ^ (this.b >>> 9);
    this.b = (this.c + (this.c << 3)) | 0;
    this.c = (this.c << 21) | (this.c >>> 11);
    this.c = (this.c + t) | 0;
    return (t >>> 0) / 4294967296;
  }

  uniform(min: number, max: number): number {
    return min + (max - min) * this.next();
  }

  gaussian(): number {
    if (this.spare !== null) {
      const spare = this.spare;
      this.spare = null;
      return spare;
    }
    let u = 0;
    while (u === 0) u = this.next();
    const r = Math.sqrt(-2 * Math.log(u));
    const angle = 2 * Math.PI * this.next();
    this.spare = r * Math.sin(angle);
    return r * Math.cos(angle);
  }
}

export interface RandomStreamMemory {
  a: number;
  b: number;
  c: number;
  d: number;
  spare: number | null;
}

/** The named streams of one session. Call it with a name; save and restore it to continue the same draws. */
export interface RandomStreams {
  (name: string): SeededStream;
  /** Position of every stream drawn from so far. */
  snapshot(): Record<string, RandomStreamMemory>;
  /** Goes back to the saved positions. A stream not in them starts over. */
  restore(memory: Record<string, RandomStreamMemory>): void;
}

/** Named streams from one session seed. A new consumer does not shift the draws of another. */
export function randomStreams(seed: number): RandomStreams {
  const streams = new Map<string, SeededStream>();
  const create = (name: string) => new SeededStream(fnv1a(`${seed >>> 0}:${name}`));
  const stream = (name: string): SeededStream => {
    let found = streams.get(name);
    if (!found) streams.set(name, (found = create(name)));
    return found;
  };
  return Object.assign(stream, {
    snapshot: () => Object.fromEntries([...streams].map(([name, s]) => [name, s.save()])),
    restore: (memory: Record<string, RandomStreamMemory>) => {
      // In place, because a holder may keep the stream object.
      for (const [name, s] of streams) if (!(name in memory)) s.restore(create(name).save());
      for (const [name, saved] of Object.entries(memory)) stream(name).restore(saved);
    },
  });
}
