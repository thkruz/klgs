import { createHash } from 'node:crypto';
import { sameBytes, uint } from './bytes';
import { KEY_BYTES, type RandomSource } from './crypto';
import { SecurityError } from './errors';
import { keyKind, type KeyKind, type KeyState, type KeyStore } from './keys';
import training from './link-keys.training.json';

const FORMAT = 'klgs-link-keys';
type LiveState = Exclude<KeyState, 'destroyed'>;
interface FileKey { readonly id: number; readonly state: LiveState; readonly publicTraining: boolean; readonly bytes: Uint8Array }

const bad = (why: string): SecurityError => new SecurityError('BAD_KEY_FILE', `link key file: ${why}`);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A checked key file. It shows IDs only; the bytes go to a KeyStore. */
export class KeyFile {
  readonly #keys: readonly FileKey[];
  private constructor(keys: readonly FileKey[]) { this.#keys = keys; }

  /** Takes the text of a file or its parsed JSON. No message quotes the content, since a wrong file may hold real keys. */
  static parse(input: unknown): KeyFile {
    let v = input;
    if (typeof v === 'string') {
      try { v = JSON.parse(v); } catch { throw bad('not JSON'); }
    }
    if (!isRecord(v)) throw bad('not an object');
    if (v.format !== FORMAT || v.version !== 1) throw bad(`format is not ${FORMAT} version 1`);
    if (typeof v.publicTraining !== 'boolean') throw bad('publicTraining must be true or false');
    if (v.publicTraining && (typeof v.notice !== 'string' || !v.notice)) throw bad('public training keys need a notice');
    if (!Array.isArray(v.keys) || !v.keys.length) throw bad('no keys');
    const keys: FileKey[] = [];
    for (const k of v.keys as unknown[]) {
      if (!isRecord(k) || typeof k.id !== 'number') throw bad('a key without an ID');
      const id = k.id;
      let kind: KeyKind;
      try { kind = keyKind(id); } catch { throw bad('a key ID is out of range'); }
      if (k.kind !== kind) throw bad(`key ${id} must have kind ${kind}`);
      if (k.state !== 'pre-active' && k.state !== 'active' && k.state !== 'deactivated') throw bad(`key ${id} has no usable state`);
      if (typeof k.hex !== 'string' || !/^[0-9a-f]{64}$/i.test(k.hex)) throw bad(`key ${id} is not ${KEY_BYTES} octets in hex`);
      const bytes = Uint8Array.from(k.hex.match(/../g)!, (h) => parseInt(h, 16));
      if (keys.some((o) => o.id === id)) throw bad(`key ${id} is there twice`);
      const twin = keys.find((o) => sameBytes(o.bytes, bytes));
      if (twin) throw bad(`keys ${twin.id} and ${id} are the same`);
      if (k.publicTraining !== undefined && typeof k.publicTraining !== 'boolean') throw bad(`key ${id}: publicTraining must be true or false`);
      keys.push({ id, state: k.state, publicTraining: k.publicTraining ?? v.publicTraining, bytes });
    }
    return new KeyFile(keys);
  }

  /** True when one or more of the keys are public. */
  get publicTraining(): boolean { return this.#keys.some((k) => k.publicTraining); }
  get ids(): number[] { return this.#keys.map((k) => k.id); }
  each(fn: (key: FileKey) => void): void { this.#keys.forEach(fn); }
  toJSON(): { publicTraining: boolean; ids: number[] } { return { publicTraining: this.publicTraining, ids: this.ids }; }
}

/** The public training keys of this package. Everyone has them, so they protect nothing. */
export function trainingKeyFile(): KeyFile { return KeyFile.parse(training); }

const TRAINING_LABEL = 'KLGS-PUBLIC-TRAINING-KEY';
/** The public training keys of one spacecraft, so that frames for one do not pass the MAC of another. They protect nothing either. */
export function trainingKeyFileFor(scid: number): KeyFile {
  if (!Number.isInteger(scid) || scid < 0 || scid > 1023) throw new SecurityError('BAD_CHANNEL', `${scid} is not a spacecraft ID`);
  const keys = training.keys.map((k) => ({
    ...k, hex: createHash('sha256').update(TRAINING_LABEL).update(uint(scid, 2)).update(uint(k.id, 2)).update(Buffer.from(k.hex, 'hex')).digest('hex'),
  }));
  return KeyFile.parse({ ...training, keys });
}

/** 32 octets that no key in the store or the file has. A second equal draw means that the random source is broken. */
export function freshKey(random: RandomSource, taken: (bytes: Uint8Array) => boolean): Uint8Array {
  for (let tries = 0; tries < 2; tries++) {
    const bytes = random(KEY_BYTES).slice();
    if (bytes.length === KEY_BYTES && !taken(bytes)) return bytes;
  }
  throw new SecurityError('DUPLICATE_KEY', 'the random source repeats itself');
}

/**
 * SECRET: the text of a key file with the key bytes, to keep keys over a restart or to hand them to the simulated craft
 * outside the space link. Never log it or send it in a state message. Destroyed keys are left out.
 */
export function exportSecretKeyFile(store: KeyStore): string {
  const live: { id: number; kind: KeyKind; state: LiveState; publicTraining: boolean }[] = [];
  for (const { id, kind, state, publicTraining } of store.list()) if (state !== 'destroyed') live.push({ id, kind, state, publicTraining });
  const publicTraining = live.length > 0 && live.every((k) => k.publicTraining);
  return JSON.stringify({
    format: FORMAT, version: 1, publicTraining,
    notice: publicTraining ? training.notice : 'Simulation keys. Keep this file private.',
    keys: live.map(({ id, kind, state, publicTraining: pub }) => ({ id, kind, state, publicTraining: pub, hex: store.use(id, [state], (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')) })),
  }, null, 2);
}
