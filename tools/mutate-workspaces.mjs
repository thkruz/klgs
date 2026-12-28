import { statSync, readdirSync, realpathSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

process.chdir(realpathSync.native(process.cwd()));
const workspaces = ['packages', 'missions'].flatMap((dir) =>
  readdirSync(dir).filter((name) => existsSync(join(dir, name, 'package.json'))).map((name) => dir + '/' + name)
);
const requested = process.argv.slice(2);
for (const name of requested) {
  if (!workspaces.includes(name)) throw new Error('Unknown workspace ' + name);
}
const targets = requested.length ? requested : workspaces;
if (!targets.length) throw new Error('No workspaces found');
const config = JSON.parse(readFileSync('stryker.config.json', 'utf8'));
const failures = [];
for (const workspace of targets) {
  const dir = 'reports/workspaces/' + workspace;
  mkdirSync(dir, { recursive: true });
  const mutate = config.mutate.filter((glob) => glob.startsWith(workspace.split('/')[0] + '/'))
    .map((glob) => glob.replace('/*/', '/' + workspace.split('/')[1] + '/'));
  if (workspace === 'packages/server') mutate.push(...config.mutate.filter((glob) => glob.startsWith('tools/')));
  const file = dir + '/config.json';
  const report = dir + '/mutation.json';
  writeFileSync(file, JSON.stringify({
    ...config, mutate, incrementalFile: dir + '/incremental.json',
    reporters: ['progress', 'json', 'html'],
    htmlReporter: { fileName: dir + '/mutation.html' }, jsonReporter: { fileName: report },
  }, null, 2));
  console.log('Starting', workspace, new Date().toISOString());
  const started = Date.now();
  const result = spawnSync(process.execPath, ['tools/mutate.mjs', 'run', file], {
    stdio: 'inherit', env: { ...process.env, KLGS_MUTATION_TESTS: workspace + '/test/**/*.test.ts' },
  });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(workspace + ' interrupted by ' + result.signal);
  if (result.status || !existsSync(report) || statSync(report).mtimeMs < started) {
    failures.push(workspace);
    console.error('Failed', workspace, result.status);
    continue;
  }
  const { files } = JSON.parse(readFileSync(report, 'utf8'));
  const mutants = Object.values(files).flatMap((f) => f.mutants);
  if (!mutants.length || !Object.keys(files).some((name) => name.startsWith(workspace + '/'))) {
    throw new Error('Missing results for ' + workspace);
  }
  console.log('Finished', workspace, mutants.length, 'mutants,', mutants.filter((m) => m.status === 'Survived').length, 'survived');
}
if (failures.length) throw new Error('Failed workspaces: ' + failures.join(', '));
