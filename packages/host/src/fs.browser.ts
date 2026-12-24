// Files in the memory of a page, with the functions of node:fs that klgs uses. There is one set of files for the whole page.
// The host program keeps them with saveFiles() and puts them back with loadFiles().
import { dirname, join } from './path.browser';

interface File { /** Longer than the content, so that a log can grow without a copy for each line. */ data: Uint8Array; length: number; mtimeMs: number }
export interface SavedFile { path: string; /** Base64. */ data: string; mtimeMs: number }
/** All files and folders. Safe to write as JSON. It holds the keys of the space link, as the folder of a server does. */
export interface SavedFiles { files: SavedFile[]; folders: string[] }

const files = new Map<string, File>(), folders = new Set<string>(['/']), open = new Map<number, string>();
let nextFd = 3;

const at = (path: string): string => join('/', path);
const toBytes = (d: string | Uint8Array): Uint8Array => (typeof d === 'string' ? new TextEncoder().encode(d) : d);
function fail(code: string, call: string, path: string): never { throw Object.assign(new Error(`${code}: ${call} '${path}'`), { code }); }
function fileAt(path: string, call: string): File {
  const p = at(path);
  return files.get(p) ?? fail(folders.has(p) ? 'EISDIR' : 'ENOENT', call, path);
}
function put(path: string, content: Uint8Array, call: string) {
  const p = at(path);
  if (folders.has(p)) fail('EISDIR', call, path);
  if (!folders.has(dirname(p))) fail('ENOENT', call, path);
  files.set(p, { data: content.slice(), length: content.length, mtimeMs: Date.now() });
}
function writeAt(f: File, content: Uint8Array, offset: number) {
  const end = offset + content.length;
  if (end > f.data.length) { const more = new Uint8Array(Math.max(end, f.data.length * 2)); more.set(f.data.subarray(0, f.length)); f.data = more; }
  f.data.set(content, offset);
  f.length = Math.max(f.length, end); f.mtimeMs = Date.now();
}
const within = (folder: string) => (p: string): boolean => p.startsWith(folder === '/' ? '/' : `${folder}/`) && p !== folder;

export const existsSync = (path: string): boolean => files.has(at(path)) || folders.has(at(path));

export function mkdirSync(path: string, options?: { recursive?: boolean }): void {
  const p = at(path);
  if (files.has(p) || (folders.has(p) && !options?.recursive)) fail('EEXIST', 'mkdir', path);
  if (!options?.recursive && !folders.has(dirname(p))) fail('ENOENT', 'mkdir', path);
  for (let f = p; f !== '/'; f = dirname(f)) { if (files.has(f)) fail('ENOTDIR', 'mkdir', path); }
  for (let f = p; f !== '/'; f = dirname(f)) folders.add(f);
}

export function readdirSync(path: string): string[] {
  const p = at(path);
  if (!folders.has(p)) fail(files.has(p) ? 'ENOTDIR' : 'ENOENT', 'scandir', path);
  return [...files.keys(), ...folders].filter((f) => f !== '/' && dirname(f) === p).map((f) => f.slice(f.lastIndexOf('/') + 1)).sort();
}

export function readFileSync(path: string): Uint8Array;
export function readFileSync(path: string, encoding: 'utf8'): string;
export function readFileSync(path: string, encoding?: 'utf8'): Uint8Array | string {
  const f = fileAt(path, 'open'), content = f.data.subarray(0, f.length);
  // Node keeps a byte order mark, and so does this.
  return encoding ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(content) : content.slice();
}

export function writeFileSync(path: string, content: string | Uint8Array): void { put(path, toBytes(content), 'open'); }

export function appendFileSync(path: string, content: string | Uint8Array): void {
  if (!files.has(at(path))) return put(path, toBytes(content), 'open');
  const f = fileAt(path, 'open');
  writeAt(f, toBytes(content), f.length);
}

export function copyFileSync(from: string, to: string): void { const f = fileAt(from, 'copyfile'); put(to, f.data.subarray(0, f.length), 'copyfile'); }

/** Files only: klgs never renames a folder. */
export function renameSync(from: string, to: string): void {
  const f = fileAt(from, 'rename'), a = at(from), b = at(to);
  if (folders.has(b)) fail('EISDIR', 'rename', to);
  if (!folders.has(dirname(b))) fail('ENOENT', 'rename', to);
  files.delete(a); files.set(b, f);
}

export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void {
  const p = at(path);
  if (files.delete(p)) return;
  if (!folders.has(p)) { if (options?.force) return; fail('ENOENT', 'rm', path); }
  if (!options?.recursive) fail('ERR_FS_EISDIR', 'rm', path);
  const inside = within(p);
  for (const f of [...files.keys()]) if (inside(f)) files.delete(f);
  for (const f of [...folders]) if ((f === p || inside(f)) && f !== '/') folders.delete(f);
}

export function statSync(path: string): { size: number; mtimeMs: number; isFile(): boolean; isDirectory(): boolean } {
  const f = files.get(at(path));
  if (!f && !folders.has(at(path))) fail('ENOENT', 'stat', path);
  return { size: f?.length ?? 0, mtimeMs: f?.mtimeMs ?? 0, isFile: () => !!f, isDirectory: () => !f };
}

/** 'r' and 'r+' need the file, 'w' empties it or makes a new one. A page has one user, so the permissions of `mode` mean nothing here. */
export function openSync(path: string, flags: 'r' | 'r+' | 'w', _mode?: number): number {
  if (flags === 'w') put(path, new Uint8Array(0), 'open'); else fileAt(path, 'open');
  open.set(nextFd, at(path));
  return nextFd++;
}
function opened(fd: number, call: string): File { const p = open.get(fd); return (p !== undefined && files.get(p)) || fail('EBADF', call, String(fd)); }
export function closeSync(fd: number): void { if (!open.delete(fd)) fail('EBADF', 'close', String(fd)); }
/** Nothing to do: only saveFiles() keeps the files longer than the page. */
export function fsyncSync(fd: number): void { opened(fd, 'fsync'); }

/** Without a position, bytes go to the end, which is where a file opened with 'w' is written. */
export function writeSync(fd: number, content: string): number;
export function writeSync(fd: number, content: Uint8Array, offset?: number, length?: number, position?: number): number;
export function writeSync(fd: number, content: string | Uint8Array, offset = 0, length?: number, position?: number): number {
  const f = opened(fd, 'write'), all = toBytes(content), part = all.subarray(offset, length === undefined ? undefined : offset + length);
  writeAt(f, part, position ?? f.length);
  return part.length;
}

export async function* readLines(file: string): AsyncGenerator<string> {
  const lines = readFileSync(file, 'utf8').split(/\r\n|\n|\r/);
  if (lines.at(-1) === '') lines.pop();
  yield* lines;
}

function toBase64(b: Uint8Array): string {
  let text = '';
  for (let i = 0; i < b.length; i += 8192) text += String.fromCharCode(...b.subarray(i, i + 8192));
  return btoa(text);
}

export const saveFiles = (): SavedFiles => ({
  files: [...files].map(([path, f]) => ({ path, data: toBase64(f.data.subarray(0, f.length)), mtimeMs: f.mtimeMs })), folders: [...folders],
});
/** Puts [saved] in place of all files, or removes all without it. End the ground session that uses them first. */
export function loadFiles(saved: SavedFiles = { files: [], folders: [] }): void {
  // Read all before the present files go, so that a damaged save changes nothing.
  const next = saved.files.map(({ path, data, mtimeMs }) => { const content = Uint8Array.from(atob(data), (c) => c.charCodeAt(0)); return [at(path), { data: content, length: content.length, mtimeMs }] as const; });
  files.clear(); folders.clear(); open.clear();
  folders.add('/');
  for (const f of saved.folders) mkdirSync(f, { recursive: true });
  for (const [path, f] of next) { mkdirSync(dirname(path), { recursive: true }); files.set(path, f); }
}
