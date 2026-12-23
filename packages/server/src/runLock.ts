import { closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { StartError } from './startError';

/** In the folder of all sessions. Two servers would write the same session and use the same frame numbers. */
export const LOCK_FILE = '_server.lock';
/** The locks of this process, since its own number does not tell them from a lock that an earlier process with this number left. */
const mine = new Set<string>();

/** Takes the lock and returns the function that gives it back. The lock of a server that is gone is taken over. */
export function takeLock(sessionsDir: string, alive: (pid: number) => boolean = isAlive): () => void {
  mkdirSync(sessionsDir, { recursive: true });
  const file = resolve(join(sessionsDir, LOCK_FILE));
  for (let tries = 0; tries < 5; tries++) {
    if (create(file)) {
      mine.add(file);
      return () => { if (mine.delete(file) && holder(file) === process.pid) rmSync(file, { force: true }); };
    }
    const pid = holder(file);
    if (pid !== null && (pid === process.pid ? mine.has(file) : alive(pid))) throw taken(file, pid);
    if (pid === null && ageMs(file) < 2000) throw starting(file);
    const old = `${file}.${process.pid}.old`;
    try { renameSync(file, old); } catch { continue; }
    // Another server may have taken the lock since it was read: that one gets it back.
    const moved = holder(old);
    if (moved !== pid) { renameSync(old, file); throw moved === null ? starting(file) : taken(file, moved); }
    rmSync(old, { force: true });
  }
  throw new StartError(`The lock file ${file} can not be taken.`);
}
const taken = (file: string, pid: number): StartError => new StartError(`Another ground server (process ${pid}) uses this sessions folder. Stop it first. If no server runs, delete ${file}.`);
const starting = (file: string): StartError => new StartError(`Another ground server is starting on this sessions folder (${file}). Try again in a few seconds.`);

/** The file appears under its name with its content in one step, so nobody can take it for the lock of a server that is gone. */
function create(file: string): boolean {
  const own = `${file}.${process.pid}.new`;
  try { writeFileSync(own, String(process.pid)); linkSync(own, file); return true; }
  // Some file systems have no links.
  catch (e) { return (e as NodeJS.ErrnoException).code !== 'EEXIST' && !existsSync(file) && createInSteps(file); }
  finally { rmSync(own, { force: true }); }
}
function createInSteps(file: string): boolean {
  let fd: number;
  try { fd = openSync(file, 'wx'); } catch (e) {
    // Windows answers EPERM for a moment after a delete.
    if (['EEXIST', 'EPERM'].includes((e as NodeJS.ErrnoException).code ?? '')) return false;
    throw e;
  }
  try { writeSync(fd, String(process.pid)); } finally { closeSync(fd); }
  return true;
}
function holder(file: string): number | null {
  try { const pid = Number(readFileSync(file, 'utf8')); return Number.isInteger(pid) && pid > 0 ? pid : null; } catch { return null; }
}
function ageMs(file: string): number { try { return Date.now() - statSync(file).mtimeMs; } catch { return Infinity; } }
function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  // The process is there and belongs to somebody else.
  catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}
