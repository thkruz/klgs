// The klsat repository owns the wire protocol. This copies it here, or with --check compares the two.
// Usage: node tools/sync-klsat-protocol.mjs [--check] [path to klsat checkout, default ../klsat]
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const check = args.includes('--check');
const klsat = resolve(args.find((a) => !a.startsWith('--')) ?? join(root, '..', 'klsat'));
const from = join(klsat, 'protocol'), to = join(root, 'missions', 'klsat', 'protocol');
if (!existsSync(from)) { console.error(`no klsat checkout at ${klsat}`); process.exit(1); }
const files = readdirSync(from).filter((f) => /\.(json|md)$/.test(f));
const text = (f) => readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
const different = files.filter((f) => !existsSync(join(to, f)) || text(join(from, f)) !== text(join(to, f)));
if (check) {
  if (different.length) { console.error(`differs from klsat: ${different.join(', ')}`); process.exit(1); }
  console.log(`protocol matches klsat (${files.length} files)`);
} else {
  const git = (...a) => execFileSync('git', a, { cwd: klsat, encoding: 'utf8' }).trim();
  if (git('status', '--porcelain', '--', 'protocol')) { console.error('klsat/protocol has uncommitted changes: commit them there first'); process.exit(1); }
  for (const f of files) copyFileSync(join(from, f), join(to, f));
  writeFileSync(join(to, 'SOURCE'), `klsat ${git('rev-parse', 'HEAD')}\n`);
  console.log(different.length ? `updated ${different.join(', ')}` : 'already up to date');
}
