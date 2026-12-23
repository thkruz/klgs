import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { vectors } from './vectors';

const file = new URL('../vectors/frames.json', import.meta.url);

describe('vectors', () => {
  // UPDATE_VECTORS=1 rewrites the file.
  it('frames.json matches what the code makes', () => {
    const made = vectors();
    if (process.env.UPDATE_VECTORS) writeFileSync(file, `[\n${made.map((c) => `  ${JSON.stringify(c)}`).join(',\n')}\n]\n`);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(made);
    expect(new Set(made.map((c) => c.name)).size).toBe(made.length);
    for (const c of made) {
      expect(c.source.length).toBeGreaterThan(0);
      if (c.name.startsWith('tm-1115')) expect(c.bytes.length).toBe(2 * 1115);
    }
  });
});
