import { readFileSync } from '@klgs/host/fs';
import { KeyFile, missionPlan, provision, trainingKeyFileFor } from '@klgs/link-security';
import { StartError } from './startError';

/** The first keys by spacecraft ID. A craft that is not in it uses its public training keys. */
export type LinkKeySets = ReadonlyMap<number, KeyFile>;
const MASTER_KEY = 1;
/** The craft of this software: a set for one of them must not hold the training keys of another. */
const KNOWN_SCIDS = [0x0a0, 0x0a1, 0x0a2];
const craft = (scid: number): string => `spacecraft 0x${scid.toString(16).toUpperCase().padStart(3, '0')}`;

/**
 * The key file of KLSAT_LINK_KEYS: one key file with a field "scid", or a list of them. It is checked before the server writes or opens
 * anything, because at the hello of a craft it would be too late. No message quotes the content.
 */
export function namedKeys(path: string | undefined): LinkKeySets {
  if (!path) return new Map();
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch { throw stop('it can not be read'); }
  let content: unknown;
  try { content = JSON.parse(text); } catch { throw stop('it is not JSON'); }
  const list: unknown[] = Array.isArray(content) ? content : [content], sets = new Map<number, KeyFile>();
  if (!list.length) throw stop('it has no keys');
  for (const entry of list) {
    const scid = (entry as { scid?: unknown } | null)?.scid;
    if (typeof scid !== 'number' || !Number.isInteger(scid) || scid < 0 || scid > 1023) throw stop('each set of keys needs the spacecraft ID as the number "scid", 0 to 1023');
    if (sets.has(scid)) throw stop(`${craft(scid)} is there twice`);
    sets.set(scid, checked(scid, entry));
  }
  const used = new Map<string, number>();
  const claim = (scid: number, file: KeyFile) => file.each((key) => {
    const text = Array.from(key.bytes, (b) => b.toString(16).padStart(2, '0')).join(''), other = used.get(text);
    // The numbers of two craft run on their own, so with one key the same IV would come twice.
    if (other !== undefined) throw stop(`${craft(other)} and ${craft(scid)} share a key (${key.id}); each needs its own`);
    used.set(text, scid);
  });
  for (const [scid, file] of sets) claim(scid, file);
  for (const scid of KNOWN_SCIDS) if (!sets.has(scid)) claim(scid, trainingKeyFileFor(scid));
  return sets;
}
function checked(scid: number, entry: unknown): KeyFile {
  let file: KeyFile;
  try { file = KeyFile.parse(entry); } catch (e) { throw stop(`${craft(scid)}: ${(e as Error).message.replace(/^link key file: /, '')}`); }
  const states = new Map<number, string>();
  file.each((key) => states.set(key.id, key.state));
  for (const id of [MASTER_KEY, ...missionPlan(scid).flatMap((p) => (p.keyId === null ? [] : [p.keyId]))])
    if (states.get(id) !== 'active') throw stop(`${craft(scid)}: key ${id} ${states.has(id) ? `is ${states.get(id)}, not active` : 'is missing'}`);
  try { provision('ground', file, missionPlan(scid)); } catch { throw stop(`${craft(scid)}: the keys do not fit the associations of the space link`); }
  return file;
}
const stop = (why: string): StartError => new StartError(`The key file for the space link (KLSAT_LINK_KEYS) can not be used: ${why}.`);
