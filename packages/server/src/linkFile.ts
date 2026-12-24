import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeSync } from '@klgs/host/fs';
import { join } from '@klgs/host/path';
import { skipNumbers } from './linkSecurity';
import type { LinkSecuritySaved } from './linkSecurity';
import type { SpaceLinkSaved } from './spaceLink';
import type { SentTarget } from './runFile';

/**
 * What the space link needs after a restart. SECRET: it holds the keys and fingerprints of them, so it has its own folder outside the
 * session folders and goes in no export, download, event or message. Numbers and keys are in one file, because an old number with a
 * newer key is a fault. Each craft has its own file, so that two of them never overwrite each other.
 */
export interface LinkSaved { scid: number; link: SpaceLinkSaved; security: LinkSecuritySaved; keys: string; /** The server stopped in order, so every number it used is here. */ closed?: boolean }
/** In the folder of all sessions: a new session goes on with the numbers, because the craft does. */
export const LINK_FOLDER = '_link-secrets';
const NAME = /^link-secrets\.(sim|phone)\.([0-9a-f]{3})\.json(\.bak)?$/;
const PLAIN = 'link-plain.json';
export const linkFileName = (target: SentTarget, scid: number): string => `link-secrets.${target}.${scid.toString(16).padStart(3, '0')}.json`;

/** A saved state, and whether it is the newest file or the copy before it. */
export interface LinkCopy { target: SentTarget; saved: LinkSaved; older: boolean }

export class LinkStore {
  private readonly dir: string;
  /** By file name, newest first. Empty where there were files and none is readable. */
  private readonly copies = new Map<string, LinkCopy[]>();
  /** The files whose newest version is good. Another one never replaces the last good copy. */
  private readonly good = new Set<string>();
  private readonly plain: Set<SentTarget>;
  private started = false;

  constructor(sessionsDir: string) {
    this.dir = join(sessionsDir, LINK_FOLDER);
    mkdirSync(this.dir, { recursive: true });
    for (const name of readdirSync(this.dir).sort()) {
      // Only one server runs on this folder, so nobody is writing it.
      if (name.endsWith('.tmp')) { rmSync(join(this.dir, name), { force: true }); continue; }
      const m = NAME.exec(name);
      if (!m) continue;
      const file = name.replace(/\.bak$/, ''), saved = read(join(this.dir, name), parseInt(m[2], 16)), list = this.copies.get(file) ?? [];
      this.copies.set(file, saved ? [...list, { target: m[1] as SentTarget, saved, older: !!m[3] }] : list);
    }
    this.plain = new Set(readPlain(join(this.dir, PLAIN)));
  }
  /** Undefined for a craft without a file. */
  find(target: SentTarget, scid: number): readonly LinkCopy[] | undefined { return this.copies.get(linkFileName(target, scid)); }
  all(): LinkCopy[] { return [...this.copies.values()].flatMap((list) => list.slice(0, 1)); }
  /** The newest version was usable. */
  trust(target: SentTarget, scid: number) { this.good.add(linkFileName(target, scid)); }
  /**
   * When the server runs, before a craft can connect (a second call does nothing): leaves out the numbers that the run before may have used without storing them. Both
   * files get the new numbers, so that no copy leads back to numbers of this run. Returns the files where that failed.
   */
  start(): string[] {
    const failed: string[] = [];
    if (this.started) return failed;
    this.started = true;
    for (const [name, list] of this.copies) {
      const next = list.flatMap((copy): LinkCopy[] => {
        const { closed, ...saved } = copy.saved, security = closed && !copy.older ? saved.security : skipNumbers({ state: saved.security, keys: saved.keys }, copy.older);
        return security ? [{ ...copy, saved: { ...saved, security } }] : [];
      });
      if (!next.length) continue;
      this.copies.set(name, next);
      try { this.writeBoth(name, next[0].saved); } catch { failed.push(name); }
    }
    return failed;
  }
  /** The server stops in order: call it after the last save. Without a start the files stay as they are. */
  close() {
    if (!this.started) return;
    for (const [name, [copy]] of this.copies) {
      if (copy) try { this.writeBoth(name, { ...copy.saved, closed: true }); } catch { /* the next start leaves out numbers */ }
    }
  }
  private writeBoth(name: string, saved: LinkSaved) {
    const file = join(this.dir, name), text = JSON.stringify(saved);
    write(this.dir, file, text, this.good.has(name));
    write(this.dir, file, text, true);
    this.good.add(name);
  }
  save(target: SentTarget, saved: LinkSaved, text: string) {
    const name = linkFileName(target, saved.scid), file = join(this.dir, name);
    this.copies.set(name, [{ target, saved, older: false }]);
    write(this.dir, file, text, this.good.has(name));
    this.good.add(name);
  }
  /** The craft that get plain packets although they offer frames. */
  get plainTargets(): SentTarget[] { return [...this.plain].sort(); }
  setPlain(target: SentTarget, on: boolean) {
    const next = new Set(this.plain);
    if (on) next.add(target); else next.delete(target);
    write(this.dir, join(this.dir, PLAIN), JSON.stringify([...next].sort()), false);
    if (on) this.plain.add(target); else this.plain.delete(target);
  }
}

/** The reason of a failure is left out: a parser quotes the text, and that is key material. */
function read(file: string, scid: number): LinkSaved | null {
  try {
    const s = JSON.parse(readFileSync(file, 'utf8')) as Partial<LinkSaved> | null;
    return s && s.scid === scid && typeof s.keys === 'string' && !!s.security && Array.isArray(s.link?.open) ? s as LinkSaved : null;
  } catch { return null; }
}
function readPlain(file: string): SentTarget[] {
  try { const list: unknown = JSON.parse(readFileSync(file, 'utf8')); return Array.isArray(list) ? list.filter((t): t is SentTarget => t === 'sim' || t === 'phone') : []; }
  catch { return []; }
}
/** All or nothing, also when the power fails. `keep`: the present file becomes the copy. */
function write(dir: string, file: string, text: string, keep: boolean) {
  const tmp = `${file}.tmp`, fd = openSync(tmp, 'w', 0o600);
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  if (keep) {
    // Without the present file there is nothing to keep, and the copy stays.
    try { renameSync(file, `${file}.bak`); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  }
  renameSync(tmp, file);
  syncFolder(dir);
}
/** Windows can not do this for a folder. */
function syncFolder(dir: string) {
  try { const fd = openSync(dir, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); } } catch { /* not possible here */ }
}
