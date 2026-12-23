import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { exportSecretKeyFile, KeyStore, trainingKeyFileFor } from '@klgs/link-security';
import { startServer } from '../src/app';
import { namedKeys } from '../src/linkKeys';
import { LOCK_FILE, takeLock } from '../src/runLock';

const dirs: string[] = [], folder = () => { const d = mkdtempSync(join(tmpdir(), 'klgs-start-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) try { rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { console.error(e); } });
const gone = () => spawnSync(process.execPath, ['-e', '']).pid;

describe('the lock of the sessions folder', () => {
  it('keeps a second server out before it writes anything, and is gone after the close', async () => {
    const dir = folder(), first = await startServer({ port: 0, sessionsDir: dir, quiet: true, broadcastMs: 1000 }), before = readdirSync(dir).sort();
    expect(readFileSync(join(dir, LOCK_FILE), 'utf8')).toBe(String(process.pid));
    await expect(startServer({ port: 0, sessionsDir: dir, newSession: true, quiet: true })).rejects.toThrow(/Another ground server/);
    expect(readdirSync(dir).sort()).toEqual(before);
    await first.close(); expect(existsSync(join(dir, LOCK_FILE))).toBe(false);
    await (await startServer({ port: 0, sessionsDir: dir, quiet: true })).close();
  });
  it('is taken over from a server that is gone, and not from one that runs', () => {
    const dir = folder(), file = join(dir, LOCK_FILE);
    writeFileSync(file, String(gone())); takeLock(dir)(); expect(readdirSync(dir)).toEqual([]);
    // An earlier process had the same number.
    writeFileSync(file, String(process.pid)); takeLock(dir)();
    writeFileSync(file, String(process.ppid)); expect(() => takeLock(dir)).toThrow(/Another ground server/); expect(existsSync(file)).toBe(true);
    writeFileSync(file, ''); expect(() => takeLock(dir)).toThrow(/is starting/);
    utimesSync(file, 1, 1); takeLock(dir)();
  });
  it('is given back when the start fails', async () => {
    const dir = folder();
    await expect(startServer({ port: 0, sessionsDir: dir, resumeSession: 'm-20000101-01', quiet: true })).rejects.toThrow();
    expect(existsSync(join(dir, LOCK_FILE))).toBe(false);
  });
});

describe('two servers that start in the same instant', () => {
  it('gives the lock back to a server that took over the old one meanwhile, also when that one has no process number yet', () => {
    for (const [content, why] of [['', /is starting/], [String(process.ppid), /Another ground server/]] as const) {
      const dir = folder(), file = join(dir, LOCK_FILE); writeFileSync(file, '999999');
      expect(() => takeLock(dir, () => { rmSync(file); writeFileSync(file, content); return false; })).toThrow(why);
      expect(readFileSync(file, 'utf8')).toBe(content); expect(readdirSync(dir)).toEqual([LOCK_FILE]);
    }
  });
  it('lets the lock appear with its process number', async () => {
    const script = join(folder(), 'watch.mjs'), dir = folder(), file = join(dir, LOCK_FILE);
    writeFileSync(script, `import { readFileSync } from 'node:fs'; let empty = 0; process.stdout.write('on');
      const end = Date.now() + 1500; while (Date.now() < end) { try { if (!readFileSync(process.argv[2], 'utf8')) empty++; } catch {} } process.stdout.write(' ' + empty);`);
    const child = spawn(process.execPath, [script, file]); let out = ''; child.stdout.on('data', (d) => { out += d; });
    const closed = new Promise((r) => { child.on('close', r); });
    while (!out) await new Promise((r) => setTimeout(r, 5));
    while (child.exitCode === null) { for (let i = 0; i < 50; i++) { try { takeLock(dir)(); } catch { /* the reader has it open */ } } await new Promise((r) => setTimeout(r)); }
    await closed; expect(out).toBe('on 0');
  });
});

describe('KLSAT_LINK_KEYS', () => {
  afterEach(() => { delete process.env.KLSAT_LINK_KEYS; });
  const set = (scid: number, from = scid) => ({ scid, ...JSON.parse(exportSecretKeyFile(KeyStore.fromFile(trainingKeyFileFor(from)))) });
  const file = (content: unknown) => { const f = join(folder(), 'keys.json'); writeFileSync(f, typeof content === 'string' ? content : JSON.stringify(content)); return f; };
  it('takes one set or one per craft', () => {
    expect([...namedKeys(file(set(0x0a1))).keys()]).toEqual([0x0a1]);
    expect([...namedKeys(file([set(0x0a1), set(0x0a2)])).keys()]).toEqual([0x0a1, 0x0a2]);
    expect(namedKeys(undefined).size).toBe(0);
  });
  const change = (id: number, more: object | null) => { const s = set(0x0a1); s.keys = s.keys.flatMap((k: any) => (k.id !== id ? [k] : more ? [{ ...k, ...more }] : [])); return s; };
  it.each([
    ['no JSON', 'abcdef0123', /not JSON/], ['no craft', { ...set(0x0a1), scid: undefined }, /spacecraft ID/], ['a craft twice', [set(0x0a1), set(0x0a1)], /0x0A1 is there twice/],
    ['a key for two craft', [set(0x0a1), set(0x0a2, 0x0a1)], /share a key/], ['the training keys of another craft', set(0x0a1, 0x0a2), /share a key/],
    ['a missing key', change(130, null), /0x0A1: key 130 is missing/], ['a key that is not active', change(130, { state: 'pre-active' }), /key 130 is pre-active, not active/],
    ['a missing master key', change(1, null), /key 1 is missing/], ['no key file', { scid: 1 }, /0x001: format/], ['nothing', [], /no keys/],
  ])('stops the start before anything is written with %s', async (_name, content, why) => {
    process.env.KLSAT_LINK_KEYS = file(content);
    const dir = folder(), e = await startServer({ port: 0, sessionsDir: dir, quiet: true }).then(() => null, (x: Error) => x);
    expect(e!.message).toMatch(why); expect(e!.name).toBe('StartError'); expect(e!.message).not.toMatch(/[0-9a-f]{10}/i);
    expect(readdirSync(dir)).toEqual([]);
  });
});
