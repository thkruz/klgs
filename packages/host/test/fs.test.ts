import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as nodeJoin, posix } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import * as node from '@klgs/host/fs';
import * as page from '@klgs/host/fs.browser';
import * as path from '@klgs/host/path.browser';

const root = mkdtempSync(nodeJoin(tmpdir(), 'klgs-host-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let run = 0;
beforeEach(() => { page.loadFiles(); run++; });

type Files = Pick<typeof page, 'appendFileSync' | 'closeSync' | 'copyFileSync' | 'existsSync' | 'fsyncSync' | 'openSync' | 'readdirSync' | 'readLines' | 'renameSync' | 'rmSync' | 'statSync' | 'writeFileSync' | 'writeSync'>
  & { mkdirSync(p: string, o?: { recursive?: boolean }): unknown; readFileSync: typeof page.readFileSync };
/** Does [steps] with the files of Node and with those of a page, and expects the same answers. */
async function same<T>(steps: (fs: Files, dir: string, code: (f: () => unknown) => string) => T | Promise<T>): Promise<T> {
  const code = (f: () => unknown) => { try { f(); return 'no error'; } catch (e) { return String((e as { code?: string }).code); } };
  const results: T[] = [];
  for (const [fs, dir] of [[node, nodeJoin(root, String(run))], [page, '/data']] as [Files, string][]) { fs.mkdirSync(dir, { recursive: true }); results.push(await steps(fs, dir, code)); }
  expect(results[1]).toEqual(results[0]);
  return results[1];
}
const lines = async (fs: Files, file: string) => { const out: string[] = []; for await (const l of fs.readLines(file)) out.push(l); return out; };

describe('the files of a page answer as those of Node', () => {
  it('writes, appends, reads, copies and lists', async () => {
    expect(await same((fs, d) => {
      fs.writeFileSync(`${d}/b.txt`, 'é1\n'); fs.appendFileSync(`${d}/b.txt`, '2\n'); fs.appendFileSync(`${d}/a.txt`, 'new');
      fs.copyFileSync(`${d}/b.txt`, `${d}/c.txt`); fs.appendFileSync(`${d}/b.txt`, '3');
      fs.mkdirSync(`${d}/x/y`, { recursive: true }); fs.writeFileSync(`${d}/x/y/z`, new Uint8Array([1, 0, 255]));
      const s = fs.statSync(`${d}/b.txt`);
      return [fs.readFileSync(`${d}/b.txt`, 'utf8'), fs.readFileSync(`${d}/c.txt`, 'utf8'), [...fs.readFileSync(`${d}/x/y/z`)], fs.readdirSync(d), fs.readdirSync(`${d}/x`), s.size, s.isFile(), fs.statSync(d).isDirectory()];
    })).toEqual(['é1\n2\n3', 'é1\n2\n', [1, 0, 255], ['a.txt', 'b.txt', 'c.txt', 'x'], ['y'], 7, true, true]);
  });

  it('renames over a file and removes', async () => void await same((fs, d) => {
    fs.writeFileSync(`${d}/new`, 'new'); fs.writeFileSync(`${d}/old`, 'old'); fs.renameSync(`${d}/new`, `${d}/old`);
    fs.mkdirSync(`${d}/f/g`, { recursive: true }); fs.writeFileSync(`${d}/f/g/h`, 'x'); fs.writeFileSync(`${d}/f2`, 'stays');
    const before = [fs.readFileSync(`${d}/old`, 'utf8'), fs.existsSync(`${d}/new`)];
    fs.rmSync(`${d}/f`, { recursive: true, force: true }); fs.rmSync(`${d}/old`); fs.rmSync(`${d}/none`, { force: true });
    return [before, fs.readdirSync(d), fs.existsSync(`${d}/f/g/h`)];
  }));

  it('fails with the same codes', async () => void await same((fs, d, code) => {
    fs.writeFileSync(`${d}/f`, 'x'); fs.mkdirSync(`${d}/dir`);
    return [
      () => fs.readFileSync(`${d}/none`, 'utf8'), () => fs.writeFileSync(`${d}/none/f`, 'x'), () => fs.appendFileSync(`${d}/none/f`, 'x'), () => fs.readdirSync(`${d}/none`),
      () => fs.statSync(`${d}/none`), () => fs.renameSync(`${d}/none`, `${d}/g`), () => fs.rmSync(`${d}/none`), () => fs.copyFileSync(`${d}/none`, `${d}/g`), () => fs.openSync(`${d}/none`, 'r+'),
      () => fs.mkdirSync(`${d}/dir`), () => fs.mkdirSync(`${d}/no/dir`), () => fs.mkdirSync(`${d}/dir`, { recursive: true }), () => fs.rmSync(`${d}/dir`), () => fs.closeSync(9999),
    ].map(code);
  }));

  it('writes at a position: out of order, over old bytes and past the end', async () => void await same((fs, d) => {
    const f = `${d}/part`;
    fs.writeFileSync(f, new Uint8Array(0));
    const fd = fs.openSync(f, 'r+'), data = new Uint8Array([9, 1, 2, 3, 9]);
    const n = [fs.writeSync(fd, data, 1, 3, 6), fs.writeSync(fd, data, 0, 2, 0), fs.writeSync(fd, data, 0, 1, 7)];
    fs.fsyncSync(fd); fs.closeSync(fd);
    return [n, [...fs.readFileSync(f)]];
  }));

  it("opens with 'w' as an empty file and writes text", async () => void await same((fs, d) => {
    fs.writeFileSync(`${d}/t`, 'a longer old text');
    const fd = fs.openSync(`${d}/t`, 'w', 0o600), n = fs.writeSync(fd, 'né');
    fs.closeSync(fd);
    return [n, fs.readFileSync(`${d}/t`, 'utf8')];
  }));

  it.each(['', 'a', 'a\n', 'a\r\nb\r\n', '\n\na\n\n', 'é€😀\n{"x":1}', '\uFEFFa\nb'])('reads the lines of %j', async (text) => void await same(async (fs, d) => {
    fs.writeFileSync(`${d}/l`, text);
    return [await lines(fs, `${d}/l`), fs.readFileSync(`${d}/l`, 'utf8')];
  }));
});

describe('the files of a page', () => {
  it('gives copies: a change of the bytes read or written does not change the file', () => {
    const data = new Uint8Array([1, 2]);
    page.writeFileSync('/f', data); data[0] = 9; page.readFileSync('/f')[1] = 9;
    expect([...page.readFileSync('/f')]).toEqual([1, 2]);
  });

  it('comes back from JSON, with folders, times and bytes, and replaces what was there', () => {
    const all = Uint8Array.from({ length: 20_000 }, (_, i) => i & 0xff);
    page.mkdirSync('/a/empty', { recursive: true }); page.writeFileSync('/a/bytes', all); page.appendFileSync('/a/log', '1\n'); page.appendFileSync('/a/log', '2\n');
    const time = page.statSync('/a/log').mtimeMs, saved = JSON.parse(JSON.stringify(page.saveFiles()));
    page.loadFiles(); expect(page.readdirSync('/')).toEqual([]);
    page.writeFileSync('/other', 'x'); page.loadFiles(saved);
    expect(page.readdirSync('/')).toEqual(['a']); expect(page.readdirSync('/a')).toEqual(['bytes', 'empty', 'log']);
    expect(page.readFileSync('/a/bytes')).toEqual(all); expect(page.statSync('/a/log').mtimeMs).toBe(time);
    page.appendFileSync('/a/log', '3\n'); expect(page.readFileSync('/a/log', 'utf8')).toBe('1\n2\n3\n');
  });

  it('keeps the present files when a save is damaged', () => {
    page.writeFileSync('/f', 'x');
    expect(() => page.loadFiles({ files: [{ path: '/g', data: '%', mtimeMs: 0 }], folders: [] })).toThrow();
    expect(page.readdirSync('/')).toEqual(['f']);
  });
});

it('paths as node:path/posix', () => {
  for (const parts of [['a', 'b'], ['/a', 'b/c'], ['/a/', '/b'], ['a', '..', 'b'], ['/', '..', 'x'], ['..', '../a'], ['', 'a'], [''], ['.'], ['/'], ['/a', './b', '../c.json']]) expect(path.join(...parts)).toBe(posix.join(...parts));
  for (const p of ['/a/b', '/a', 'a', 'a/b/', '/', '/a/b.c/', '', '//a']) expect([p, path.basename(p)]).toEqual([p, posix.basename(p)]);
  for (const p of ['/a/b', '/a', 'a', 'a/b/', '/', '/a/b.c/', '']) expect([p, path.dirname(p)]).toEqual([p, posix.dirname(p)]);
});

describe('page filesystem boundaries', () => {
  it('preserves the source on failed renames and distinguishes files from directories', () => {
    page.mkdirSync('/folder');
    page.writeFileSync('/source', 'abc');
    expect(() => page.renameSync('/source', '/folder')).toThrow(/EISDIR.*rename/);
    expect(() => page.renameSync('/source', '/missing/file')).toThrow(/ENOENT.*rename/);
    expect(page.readFileSync('/source', 'utf8')).toBe('abc');
    expect(() => page.readFileSync('/folder')).toThrow(/EISDIR/);
    expect(() => page.writeFileSync('/folder', 'x')).toThrow(/EISDIR/);
    expect(() => page.mkdirSync('/source/child', { recursive: true })).toThrow(/ENOTDIR/);
    expect(page.existsSync('/source/child')).toBe(false);
    expect(page.existsSync('/folder')).toBe(true);
  });

  it('clears an entire tree without removing its sibling or the root', () => {
    page.mkdirSync('/data/sub', { recursive: true });
    page.mkdirSync('/database');
    page.writeFileSync('/data/sub/f', 'x');
    page.rmSync('/data', { recursive: true });
    expect(page.existsSync('/data/sub')).toBe(false);
    expect(page.readdirSync('/')).toEqual(['database']);
    page.rmSync('/', { recursive: true });
    expect(page.readdirSync('/')).toEqual([]);
    expect(page.statSync('/').isDirectory()).toBe(true);
  });

  it('invalidates open handles when a saved session replaces the files', () => {
    page.writeFileSync('/f', 'old');
    const fd = page.openSync('/f', 'r+');
    const saved = page.saveFiles();
    saved.files[0].mtimeMs = 1234;
    page.loadFiles(saved);
    expect(page.statSync('/f').mtimeMs).toBe(1234);
    expect(() => page.fsyncSync(fd)).toThrow(/EBADF.*fsync/);
    expect(() => page.writeSync(fd, 'new')).toThrow(/EBADF.*write/);
    expect(page.readFileSync('/f', 'utf8')).toBe('old');
  });

  it('strips repeated separators around the last path component', () => {
    expect(path.dirname('/one///two///')).toBe('/one');
    expect(path.basename('/one///two///')).toBe('two');
    expect(path.dirname('///')).toBe('/');
  });
});
