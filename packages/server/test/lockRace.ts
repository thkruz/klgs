// One of several processes that take the same lock again and again: node --import tsx lockRace.ts <folder> <log> <rounds>
import { appendFileSync } from 'node:fs';
import { takeLock } from '../src/runLock';
import { StartError } from '../src/startError';

const [, , dir, log, rounds] = process.argv, sleep = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
for (let i = 0; i < Number(rounds); i++) {
  try {
    const give = takeLock(dir);
    appendFileSync(log, `take ${process.pid}\n`); sleep(Math.random() * 4); appendFileSync(log, `give ${process.pid}\n`);
    give();
  } catch (e) { if (!(e instanceof StartError)) throw e; }
}
