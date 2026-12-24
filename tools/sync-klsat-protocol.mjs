// The klsat repository owns the wire protocol. This copies it here, or with --check compares the two.
// Usage: node tools/sync-klsat-protocol.mjs [--check] [path to klsat checkout, default ../klsat]
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const check = args.includes('--check');
const klsat = resolve(args.find((a) => !a.startsWith('--')) ?? join(root, '..', 'klsat'));
const to = join(root, 'missions', 'klsat');
if (!existsSync(join(klsat, 'protocol'))) { console.error(`no klsat checkout at ${klsat}`); process.exit(1); }
const list = (dir) => readdirSync(join(klsat, dir)).filter((f) => /\.(json|md)$/.test(f)).map((f) => `${dir}/${f}`);
// Of the vectors only those for repeaters: the packages here have tests of their own for the rest.
const files = [...list('protocol'), 'protocol/vectors/repeater.json', ...list('relays')];
const text = (f) => readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
const different = files.filter((f) => !existsSync(join(to, f)) || text(join(klsat, f)) !== text(join(to, f)));
if (check) {
  if (different.length) { console.error(`differs from klsat: ${different.join(', ')}`); process.exit(1); }
  console.log(`protocol matches klsat (${files.length} files)`);
} else {
  const git = (...a) => execFileSync('git', a, { cwd: klsat, encoding: 'utf8' }).trim();
  if (git('status', '--porcelain', '--', 'protocol', 'relays')) { console.error('klsat has uncommitted changes: commit them there first'); process.exit(1); }
  for (const f of files) { mkdirSync(dirname(join(to, f)), { recursive: true }); copyFileSync(join(klsat, f), join(to, f)); }
  writeFileSync(join(to, 'protocol', 'SOURCE'), `klsat ${git('rev-parse', 'HEAD')}\n`);
  console.log(different.length ? `updated ${different.join(', ')}` : 'already up to date');
}
