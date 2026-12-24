import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { exportSecretKeyFile, KeyStore, missionPlan, provision, trainingKeyFileFor } from '@klgs/link-security';
import { startServer } from '../src/app';
import { namedKeys } from '../src/linkKeys';
import { LINK_FOLDER, linkFileName } from '../src/linkFile';
import { takeLock } from '../src/runLock';
import { StartError } from '../src/startError';

const dirs: string[] = [], folder = () => { const d = mkdtempSync(join(tmpdir(), 'klgs-start-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) try { rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { console.error(e); } });
const gone = () => spawnSync(process.execPath, ['-e', '']).pid;

const locks = (dir: string) => readdirSync(dir).filter((n) => n.endsWith('.lock'));
const lockOf = (dir: string, pid: number) => { const file = join(dir, `_server.${pid}.0123456789abcdef.lock`); writeFileSync(file, ''); return file; };

describe('the lock of the sessions folder', () => {
  it('keeps a second server out before it writes anything, and is gone after the close', async () => {
    const dir = folder(), first = await startServer({ port: 0, sessionsDir: dir, quiet: true, broadcastMs: 1000 }), before = readdirSync(dir).sort();
    expect(locks(dir)).toEqual([expect.stringContaining(`.${process.pid}.`)]);
    await expect(startServer({ port: 0, sessionsDir: dir, newSession: true, quiet: true })).rejects.toThrow(/Another ground server/);
    expect(readdirSync(dir).sort()).toEqual(before);
    await first.close(); expect(locks(dir)).toEqual([]);
    await (await startServer({ port: 0, sessionsDir: dir, quiet: true })).close();
  });
  it('is taken over from a server that is gone, and not from one that runs', () => {
    const dir = folder();
    lockOf(dir, gone()!); takeLock(dir)(); expect(readdirSync(dir)).toEqual([]);
    // An earlier process had the same number.
    lockOf(dir, process.pid); takeLock(dir)(); expect(readdirSync(dir)).toEqual([]);
    const file = lockOf(dir, process.ppid); expect(() => takeLock(dir)).toThrow(StartError); expect(() => takeLock(dir)).toThrow(/Another ground server/); expect(readdirSync(dir)).toEqual([basename(file)]);
  });
  it('is given back when the start fails', async () => {
    const dir = folder();
    await expect(startServer({ port: 0, sessionsDir: dir, resumeSession: 'm-20000101-01', quiet: true })).rejects.toThrow();
    expect(locks(dir)).toEqual([]);
  });
  it('is not taken when another server appears while the old lock is removed', () => {
    const dir = folder(), old = lockOf(dir, 999_999); let other = '';
    expect(() => takeLock(dir, (pid) => { if (pid !== 999_999) return true; other ||= lockOf(dir, process.ppid); return false; })()).not.toThrow();
    expect(existsSync(old)).toBe(false); expect(() => takeLock(dir)).toThrow(StartError); expect(readdirSync(dir)).toEqual([basename(other)]);
  });
  it('goes to one of several processes at most', async () => {
    const dir = folder(), log = join(folder(), 'log'), script = join(__dirname, 'lockRace.ts'); lockOf(dir, gone()!);
    const codes = await Promise.all(Array.from({ length: 4 }, () => new Promise((r) => { spawn(process.execPath, ['--import', 'tsx', script, dir, log, '20'], { stdio: 'inherit' }).on('close', r); })));
    expect(codes).toEqual([0, 0, 0, 0]); expect(readdirSync(dir)).toEqual([]);
    expect(readFileSync(log, 'utf8')).toMatch(/^(take (\d+)\ngive \2\n)+$/);
  }, 60_000);
});

describe('a start on a port that is taken', () => {
  it('uses no numbers of the space link', async () => {
    const dir = folder(), links = join(dir, LINK_FOLDER), name = linkFileName('sim', 0x0a1); mkdirSync(links, { recursive: true });
    const sas = provision('ground', trainingKeyFileFor(0x0a1), missionPlan(0x0a1));
    const text = JSON.stringify({ scid: 0x0a1, link: { version: 1, vs: 0, open: [], autoStart: true, parameters: { window: 10, t1Ms: 3000, limit: 3, timeoutType: 0 } }, security: { version: 1, sas: sas.snapshot(), craft: [], craftKeys: [], verified: [], unconfirmed: [], lost: false }, keys: exportSecretKeyFile(sas.keys) });
    writeFileSync(join(links, name), text);
    const first = await startServer({ port: 0, sessionsDir: folder(), quiet: true });
    await expect(startServer({ port: first.port, sessionsDir: dir, quiet: true })).rejects.toThrow(/EADDRINUSE/); await first.close();
    expect(readdirSync(links)).toEqual([name]); expect(readFileSync(join(links, name), 'utf8')).toBe(text);
    await (await startServer({ port: 0, sessionsDir: dir, quiet: true })).close(); expect(readFileSync(join(links, name), 'utf8')).not.toBe(text);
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

describe('the settings of a session', () => {
  afterEach(() => { delete process.env.KLSAT_SCHEDULE_FILE; delete process.env.KLSAT_LIMITS_OVERRIDE; });
  it('come from KLSAT_SCHEDULE_FILE and KLSAT_LIMITS_OVERRIDE', async () => {
    process.env.KLSAT_SCHEDULE_FILE = join(__dirname, '..', 'schedules', 'demo.json');
    process.env.KLSAT_LIMITS_OVERRIDE = JSON.stringify({ BATT_V: { yellowHigh: 4.31 } });
    const srv = await startServer({ port: 0, sessionsDir: folder(), quiet: true });
    try {
      expect(srv.ground['scheduleSource']).toBe('file demo.json');
      expect(srv.ground['sysDefs'].sim.find((d) => d.mnemonic === 'BATT_V')!.limits).toMatchObject({ yellowHigh: 4.31 });
    } finally { await srv.close(); }
  });
});
