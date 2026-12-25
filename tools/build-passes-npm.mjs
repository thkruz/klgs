// Builds the npm package @thkruz/klgs-passes in dist/npm/passes. With --check it also installs the package in a new,
// empty project outside the repository and uses it there. It publishes nothing.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const source = join(root, 'packages/passes');
const out = join(root, 'dist/npm/passes');
/** The public files. `orbit`, `tle` and `schedule` are for the simulated spacecraft of this repository. */
const FILES = ['conflicts', 'contactTimes', 'contactSelection', 'contactPlan', 'fixedContacts', 'scheduledContact', 'contactScheduler', 'servingSatelliteScheduler'];

const run = (command, args, cwd) => {
  // One line for the shell: npm is a script on Windows.
  const result = spawnSync([command, ...args].join(' '), { cwd, shell: true, encoding: 'utf8' });

  if (result.status !== 0) {
    console.error(result.stdout, result.stderr);
    throw new Error(`failed: ${command} ${args.join(' ')}`);
  }

  return result.stdout;
};

function build() {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, 'src'), { recursive: true });
  for (const file of FILES) cpSync(join(source, 'src', `${file}.ts`), join(out, 'src', `${file}.ts`));
  writeFileSync(join(out, 'src/index.ts'), FILES.map((file) => `export * from './${file}';\n`).join(''));
  writeFileSync(join(out, 'tsconfig.json'), JSON.stringify({
    extends: '../../../tsconfig.json',
    compilerOptions: { noEmit: false, declaration: true, rootDir: 'src', outDir: 'dist', types: [] },
    include: ['src'],
    exclude: [],
  }));
  run('npx', ['tsc', '-p', 'tsconfig.json'], out);
  // Node needs the file extension, which the source leaves out.
  for (const name of readdirSync(join(out, 'dist'))) {
    const path = join(out, 'dist', name);
    writeFileSync(path, readFileSync(path, 'utf8').replace(/(from\s+|import\()(['"])(\.\/\w+)\2/g, '$1$2$3.js$2'));
  }
  rmSync(join(out, 'src'), { recursive: true });
  rmSync(join(out, 'tsconfig.json'));

  const { version, license } = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
  const entry = (file) => ({ types: `./dist/${file}.d.ts`, default: `./dist/${file}.js` });
  writeFileSync(join(out, 'package.json'), `${JSON.stringify({
    name: '@thkruz/klgs-passes',
    version,
    description: 'Plans contacts between satellites and ground stations',
    keywords: ['satellite', 'ground-station', 'contact', 'pass', 'schedule'],
    license,
    repository: { type: 'git', url: 'git+https://github.com/thkruz/klgs.git', directory: 'packages/passes' },
    type: 'module',
    sideEffects: false,
    engines: { node: '>=22' },
    files: ['dist'],
    exports: { '.': entry('index'), ...Object.fromEntries(FILES.map((file) => [`./${file}`, entry(file)])) },
    // A peer: an app and this package must share one copy, or `instanceof Satellite` fails.
    peerDependencies: { ootk: '^8.4.0' },
    publishConfig: { access: 'public' },
  }, null, 2)}\n`);
  cpSync(join(source, 'README.md'), join(out, 'README.md'));
  cpSync(join(root, 'LICENSE'), join(out, 'LICENSE'));
}

/** The first TypeScript example of the README. */
const example = () => /```ts\n([\s\S]*?)```/.exec(readFileSync(join(source, 'README.md'), 'utf8'))[1];

function check() {
  const dir = mkdtempSync(join(tmpdir(), 'klgs-passes-'));

  try {
    const [{ filename, files }] = Object.values(JSON.parse(run('npm', ['pack', '--json', '--pack-destination', `"${dir}"`], out)));
    console.log(files.map((f) => f.path).sort().join('\n'));
    writeFileSync(join(dir, 'package.json'), '{ "name": "empty", "private": true, "type": "module" }\n');
    const { typescript, esbuild } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).devDependencies;
    // npm installs the peer ootk by itself.
    run('npm', ['install', '--no-audit', '--no-fund', `./${filename}`, `typescript@${typescript}`, `esbuild@${esbuild}`], dir);
    const copies = run('npm', ['ls', 'ootk', '--all', '--parseable'], dir).trim().split('\n').length;
    if (copies !== 1) throw new Error(`${copies} copies of ootk`);

    writeFileSync(join(dir, 'example.mjs'), example());
    const inNode = run('node', ['example.mjs'], dir);
    if (!/^\S+Z \S+Z$/m.test(inNode)) throw new Error(`the example planned no contact: ${inNode}`);
    console.log(`example in Node: ${inNode.trim().split('\n').length} contacts`);

    // The same example in a browser bundle. ootk loads two Node modules, but only when it runs in Node.
    run('npx', ['esbuild', 'example.mjs', '--bundle', '--platform=browser', '--external:module', '--external:fs/promises', '--format=esm', '--outfile=browser.mjs', '--log-level=error'], dir);
    if (run('node', ['browser.mjs'], dir) !== inNode) throw new Error('the browser bundle gives another result');
    console.log('browser bundle: same contacts');

    // Files that plan without orbits must not load ootk.
    writeFileSync(join(dir, 'plain.mjs'), "import { placeFixedContacts } from '@thkruz/klgs-passes/fixedContacts';\nimport { buildContactPlan } from '@thkruz/klgs-passes/contactPlan';\nconsole.log(placeFixedContacts, buildContactPlan);\n");
    run('npx', ['esbuild', 'plain.mjs', '--bundle', '--format=esm', '--external:ootk', '--outfile=plain.out.mjs', '--log-level=error'], dir);
    if (/['"]ootk['"]/.test(readFileSync(join(dir, 'plain.out.mjs'), 'utf8'))) throw new Error('fixedContacts or contactPlan loads ootk');

    // The types, in the way that Node resolves them and in the way that bundlers do.
    const names = FILES.map((file) => `import * as ${file} from '@thkruz/klgs-passes/${file}';\n`).join('');
    writeFileSync(join(dir, 'types.ts'), `${names}import * as all from '@thkruz/klgs-passes';
import type { Satellite, GroundStation } from 'ootk';
declare const satellite: Satellite, station: GroundStation;
export const start: Date = all.ContactScheduler.schedule([station], [satellite], new Date(), new Date())[0].start;
// @ts-expect-error a wrong type must be seen
export const wrong: number = all.ContactScheduler.schedule([station], [satellite], new Date(), new Date())[0].start;
export const files = [${FILES.join(', ')}];
`);
    for (const [module, resolution] of [['nodenext', 'nodenext'], ['esnext', 'bundler']]) {
      run('npx', ['tsc', '--noEmit', '--strict', '--skipLibCheck', 'false', '--target', 'es2022', '--lib', 'es2023,dom', '--module', module, '--moduleResolution', resolution, 'types.ts'], dir);
      console.log(`types with ${resolution}: ok`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

build();
console.log('built dist/npm/passes');
if (process.argv.includes('--check')) check();
