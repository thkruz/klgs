import { appendFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
import base from './vitest.config';

// npm links point back to the checkout. Use each package's exports to find
// the entry, then load that same path inside the instrumented sandbox.
const root = realpathSync.native(process.cwd());
const load = createRequire(join(root, 'package.json'));
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    testTimeout: 300_000,
    include: process.env.KLGS_MUTATION_TESTS?.split(',') ?? base.test?.include,
    reporters: process.env.KLGS_MUTATION_TRACE ? [{
      onTestModuleEnd(module) {
        appendFileSync(process.env.KLGS_MUTATION_TRACE!, JSON.stringify([Date.now(), module.moduleId, module.state()]) + '\n');
      },
    }] : [],
  },
  plugins: [{
    name: 'klgs-sandbox-workspaces',
    enforce: 'pre',
    resolveId(id) {
      if (!id.startsWith('@klgs/')) return;
      const name = id.split('/').slice(0, 2).join('/');
      const linked = realpathSync.native(join(root, 'node_modules', name));
      const local = name === '@klgs/mission-klsat' ? 'missions/klsat' : 'packages/' + name.slice(6);
      return resolve(root, local, relative(linked, load.resolve(id))).replaceAll('\\', '/');
    },
  }],
});
