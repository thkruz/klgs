// Fails when a package imports something its place in the architecture does not allow.
// ALLOWED lists the klgs packages each package may import. KNOWN lists existing violations:
// remove entries as they are fixed, and never add one.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ALLOWED = {
  'packages/host': [],
  'packages/equipment': [],
  'packages/rf-environment': ['@klgs/equipment'],
  'packages/station': ['@klgs/equipment', '@klgs/rf-environment'],
  'packages/mission': ['@klgs/host', '@klgs/station'],
  'packages/passes': ['@klgs/station'],
  'packages/bundle-protocol': [],
  'packages/ground-network': ['@klgs/packet-capture'],
  'packages/ground-tls': ['@klgs/ground-network', '@klgs/packet-capture'],
  'packages/bundle-node': ['@klgs/bundle-protocol', '@klgs/ground-network', '@klgs/ground-tls', '@klgs/packet-capture'],
  'packages/space-link': [],
  'packages/packet-capture': [],
  'packages/link-coding': [],
  'packages/link-frames': [],
  'packages/tracking-data': [],
  'packages/station-plan': ['@klgs/equipment'],
  'packages/spectrum-plan': ['@klgs/equipment', '@klgs/space-link'],
  'packages/cop1': [],
  'packages/file-delivery': ['@klgs/link-frames'],
  'packages/link-security': ['@klgs/host'],
  'packages/payload': ['@klgs/host', '@klgs/mission', '@klgs/station'],
  'missions/klsat': ['@klgs/mission', '@klgs/payload', '@klgs/station'],
  'packages/server': ['*'],
};
// Never imported by any package: private or product code, and the flight side.
const FORBIDDEN = /klgs-console|signalbench|signal-?range|klsat-android|^electron$|^klsat(\/|$)/i;
// Packages that also run without sockets. No package here has a user interface.
const HEADLESS = ['packages/host', 'packages/equipment', 'packages/rf-environment', 'packages/station', 'packages/mission', 'packages/passes', 'packages/space-link', 'packages/packet-capture', 'packages/link-coding', 'packages/link-frames', 'packages/cop1', 'packages/file-delivery', 'packages/link-security', 'packages/bundle-protocol', 'packages/ground-network', 'packages/bundle-node', 'packages/ground-tls', 'packages/payload', 'packages/tracking-data', 'packages/station-plan', 'missions/klsat'];
const TRANSPORT = /^ws(\/|$)/;
const UI = /^(react|react-dom|three|vite)(\/|$)/;
const KNOWN = new Set([]);

function* files(dir) {
  for (const e of readdirSync(dir)) {
    if (e === 'node_modules' || e === 'dist') continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) yield* files(p);
    else if (/\.(ts|tsx|mts|mjs|js)$/.test(e)) yield p;
  }
}

const errors = [];
const seen = new Set();
const dirs = ['packages', 'missions'].flatMap((d) => readdirSync(join(root, d)).map((n) => `${d}/${n}`));
for (const dir of dirs) {
  const allowed = ALLOWED[dir];
  if (!allowed) { errors.push(`${dir}: not listed in tools/check-imports.mjs`); continue; }
  const own = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8')).name;
  for (const file of files(join(root, dir))) {
    const rel = relative(root, file).split(sep).join('/');
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"]([^'"\n]+)['"]/g)) {
      const spec = m[1];
      if (spec.startsWith('.')) {
        if (!resolve(dirname(file), spec).startsWith(join(root, dir) + sep) && resolve(dirname(file), spec) !== join(root, dir)) errors.push(`${rel} -> ${spec}: import the other package by name`);
        continue;
      }
      if (FORBIDDEN.test(spec) && !spec.startsWith('@klgs/')) { errors.push(`${rel} -> ${spec}: not allowed in klgs`); continue; }
      if (UI.test(spec) || (HEADLESS.includes(dir) && TRANSPORT.test(spec))) errors.push(`${rel} -> ${spec}: user interface code belongs in a console product, sockets in packages/server`);
      if (!spec.startsWith('@klgs/')) continue;
      const name = spec.split('/').slice(0, 2).join('/');
      if (name === own || allowed.includes('*') || allowed.includes(name)) continue;
      const key = `${rel} -> ${name}`;
      if (KNOWN.has(key)) { seen.add(key); continue; }
      errors.push(`${key}: not allowed for ${dir}`);
    }
  }
}
for (const k of KNOWN) if (!seen.has(k)) errors.push(`${k}: fixed, so remove it from KNOWN`);
if (errors.length) { console.error(errors.join('\n')); process.exit(1); }
console.log(`imports ok (${dirs.length} packages, ${KNOWN.size} known exceptions)`);
