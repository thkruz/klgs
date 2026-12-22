import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The KLSAT mission package: its assets/, profiles/ and protocol/ folders. */
export const klsatRoot = fileURLToPath(new URL('../../../missions/klsat/', import.meta.url));

/** package.json of the installed ootk, wherever npm put it. */
export function ootkPackage(): { version: string } {
  let dir = dirname(createRequire(import.meta.url).resolve('ootk'));
  for (;;) {
    const file = join(dir, 'package.json');
    if (existsSync(file)) { const pkg = JSON.parse(readFileSync(file, 'utf8')); if (pkg.name === 'ootk' && pkg.version) return pkg; }
    if (dirname(dir) === dir) throw new Error('ootk is not installed');
    dir = dirname(dir);
  }
}
