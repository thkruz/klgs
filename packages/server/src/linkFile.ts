import { readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { KeyFile } from '@klgs/link-security';
import type { LinkSecuritySaved } from './linkSecurity';
import type { SpaceLinkSaved } from './spaceLink';
import type { SentTarget } from './runFile';

/**
 * What the space link needs after a restart. SECRET: it holds the keys and fingerprints of them, so it stays in the run folder and
 * goes in no export, download, event or message. Numbers and keys are in one file, because an old number with a newer key is a fault.
 * Each craft has its own file, so that two of them never overwrite each other.
 */
export interface LinkSaved { scid: number; link: SpaceLinkSaved; security: LinkSecuritySaved; keys: string }
const NAME = /^link-secrets\.(sim|phone)\.([0-9a-f]{3})\.json$/;
export const linkFileName = (target: SentTarget, scid: number): string => `link-secrets.${target}.${scid.toString(16).padStart(3, '0')}.json`;

/** By file name. Null for a file that can not be used. The reason is left out: a parser quotes the text, and that is key material. */
export function readLinkFiles(dir: string): Map<string, { target: SentTarget; saved: LinkSaved | null }> {
  let names: string[];
  try { names = readdirSync(dir); } catch { return new Map(); }
  return new Map(names.flatMap((name) => {
    const m = NAME.exec(name);
    return m ? [[name, { target: m[1] as SentTarget, saved: read(join(dir, name), parseInt(m[2], 16)) }] as const] : [];
  }));
}
function read(file: string, scid: number): LinkSaved | null {
  try {
    const s = JSON.parse(readFileSync(file, 'utf8')) as Partial<LinkSaved> | null;
    return s && s.scid === scid && typeof s.keys === 'string' && !!s.security && Array.isArray(s.link?.open) ? s as LinkSaved : null;
  } catch { return null; }
}
/** All or nothing. The process ID keeps two servers from writing the same temporary file. */
export function writeLinkFile(dir: string, target: SentTarget, scid: number, text: string): void {
  const file = join(dir, linkFileName(target, scid)), tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
}

/** The first keys that the owner named, or null for the public training keys of each craft. */
export function namedKeys(path: string | undefined): KeyFile | null {
  if (!path) return null;
  try { return KeyFile.parse(readFileSync(path, 'utf8')); }
  catch { throw new Error('the key file for the space link (KLSAT_LINK_KEYS) is missing or not valid'); }
}
