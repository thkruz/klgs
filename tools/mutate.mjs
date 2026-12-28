import { realpathSync } from 'node:fs';

// Vitest canonicalizes paths. Give Stryker the same root so test filters
// still match through a Windows junction or a symlinked checkout.
process.chdir(realpathSync.native(process.cwd()));
const { StrykerCli } = await import('@stryker-mutator/core');
await new StrykerCli(process.argv).run();
