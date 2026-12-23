import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { StartError } from './startError';

/**
 * In the folder of all sessions. Two servers would write the same session and use the same frame numbers. Each start makes a file of
 * its own, with the process number in the name, and then looks for others. Of two servers, the one that made its file later sees the
 * file of the other, so both can never go on. No name is used twice, so removing the file of a server that is gone never hits another one.
 */
const LOCK = /^_server\.(\d+)\.[0-9a-f]{16}\.lock$/;
/** The locks of this process, since its own number does not tell them from a lock that an earlier process with this number left. */
const mine = new Set<string>();
/** Servers that start in the same instant all step back, so each tries again after a random time, up to this much longer with each try. */
const TRIES = 6, PAUSE_MS = 50;

/** Takes the lock and returns the function that gives it back. The lock of a server that is gone does not count. */
export function takeLock(sessionsDir: string, alive: (pid: number) => boolean = isAlive): () => void {
  mkdirSync(sessionsDir, { recursive: true });
  const dir = resolve(sessionsDir);
  for (let tries = 1; ; tries++) {
    const file = join(dir, `_server.${process.pid}.${randomBytes(8).toString('hex')}.lock`);
    const release = () => { if (mine.delete(file)) remove(file); };
    writeFileSync(file, '', { flag: 'wx' });
    mine.add(file);
    let other: string | null;
    try { other = findOther(dir, file, alive); } catch (e) { release(); throw e; }
    if (!other) return release;
    release();
    if (tries === TRIES) throw new StartError(`Another ground server (process ${pidOf(other)}) uses this sessions folder or starts on it. Stop it first. If no server runs, delete ${join(dir, other)}.`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.random() * PAUSE_MS * tries);
  }
}
/** The lock of another server that runs, or null. Removes those of servers that are gone. */
function findOther(dir: string, own: string, alive: (pid: number) => boolean): string | null {
  for (const name of readdirSync(dir)) {
    const file = join(dir, name), pid = pidOf(name);
    if (pid === null || file === own) continue;
    if (pid === process.pid ? mine.has(file) : alive(pid)) return name;
    remove(file);
  }
  return null;
}
function pidOf(name: string): number | null { const m = LOCK.exec(name); return m && Number(m[1]); }
/** A file that stays behind does no harm: it stops counting when its process ends. */
function remove(file: string) { try { rmSync(file, { force: true }); } catch { /* somebody has it open */ } }
function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  // The process is there and belongs to somebody else.
  catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}
