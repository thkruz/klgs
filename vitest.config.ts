import { defineConfig } from 'vitest/config';

export default defineConfig({ test: { include: ['packages/*/test/**/*.test.ts', 'missions/*/test/**/*.test.ts'], testTimeout: 60000 } });
