import { createHash } from 'node:crypto';
import { sameBytes } from './bytes';
import { KEY_BYTES } from './crypto';
import { SecurityError } from './errors';
import type { KeyFile } from './key-file';

export type KeyKind = 'master' | 'session';
/** 355.1 section 5.4.1.2 leaves out the suspended and compromised states of the key management book. */
export type KeyState = 'pre-active' | 'active' | 'deactivated' | 'destroyed';

export interface KeyView { readonly id: number; readonly kind: KeyKind; readonly state: KeyState; readonly publicTraining: boolean }

/** The SA a session key belongs to, and the highest counter seen with it. `reserved` is the last number a snapshot covers. */
export interface KeyUse { readonly spi: number; readonly highest: bigint; readonly reserved: bigint | null }

interface Entry { kind: KeyKind; state: KeyState; bytes: Uint8Array; publicTraining: boolean; used: KeyUse | null }

export const MAX_MASTER_KEY_ID = 127;
export const MAX_KEY_ID = 0xffff;

/** 0 to 127 are master keys: 355.1 annex D4.3.4 keeps these values from session keys. */
export function keyKind(id: number): KeyKind {
  if (!Number.isInteger(id) || id < 0 || id > MAX_KEY_ID) throw new SecurityError('BAD_KEY_ID', `${id} is not a key ID`);
  return id <= MAX_MASTER_KEY_ID ? 'master' : 'session';
}

/** 355.1 sections 3.2.3.2 to 3.2.3.4: each procedure has one state it starts from and one it ends in. */
const NEXT: Partial<Record<KeyState, KeyState>> = { 'pre-active': 'active', active: 'deactivated', deactivated: 'destroyed' };

/** One-way: tells whether two keys are the same without showing either. The prefix keeps it apart from any other hash of a key. */
function digest(bytes: Uint8Array): string { return createHash('sha256').update('klgs/link-security/key-digest/1\0').update(bytes).digest('hex'); }

/** Keys live in a private field: JSON.stringify and console output show IDs and states only. */
export class KeyStore {
  readonly #keys = new Map<number, Entry>();
  /** Digests of keys that must not come back: destroyed ones, and used ones that were replaced. */
  readonly #retired = new Set<string>();

  static fromFile(file: KeyFile): KeyStore {
    const store = new KeyStore();
    file.each((k) => store.put(k.id, k.bytes, { state: k.state, publicTraining: k.publicTraining }));
    return store;
  }

  /** Stores a copy. An existing key with this ID is wiped and replaced; the caller checks first that no SA uses it. */
  put(id: number, bytes: Uint8Array, options: { state?: Exclude<KeyState, 'destroyed'>; publicTraining?: boolean } = {}): void {
    const kind = keyKind(id);
    if (bytes.length !== KEY_BYTES) throw new SecurityError('BAD_KEY_ID', `key ${id}: a key has ${KEY_BYTES} octets`);
    const twin = this.holderOf(bytes);
    if (twin !== null) throw new SecurityError('DUPLICATE_KEY', `key ${id} has the same bytes as key ${twin}`);
    if (this.isRetired(bytes)) throw new SecurityError('DUPLICATE_KEY', `key ${id} has the bytes of a key that was destroyed or replaced`);
    const old = this.#keys.get(id);
    if (old && old.state !== 'destroyed' && old.used) this.#retired.add(digest(old.bytes));
    old?.bytes.fill(0);
    this.#keys.set(id, { kind, state: options.state ?? 'pre-active', bytes: bytes.slice(), publicTraining: options.publicTraining ?? false, used: null });
  }

  /** The ID of the key with these bytes. The same bytes under two IDs, or again under one, could repeat a GCM IV. */
  holderOf(bytes: Uint8Array): number | null {
    for (const [id, k] of this.#keys) if (k.state !== 'destroyed' && sameBytes(k.bytes, bytes)) return id;
    return null;
  }

  /** True for the bytes of a destroyed key, or of a used key that was replaced. With them a TM SA would repeat its IVs. */
  isRetired(bytes: Uint8Array): boolean { return this.#retired.has(digest(bytes)); }

  has(id: number): boolean { return this.#keys.has(id); }
  state(id: number): KeyState | null { return this.#keys.get(id)?.state ?? null; }

  activate(id: number): void { this.#step(id, 'active'); }
  deactivate(id: number): void { this.#step(id, 'deactivated'); }
  /** Wipes the bytes and keeps their digest. The ID and the state stay, because a key inventory reports destroyed keys (355.1 section 5.4.2.6.3.4). */
  destroy(id: number): void {
    this.#step(id, 'destroyed');
    const { bytes } = this.#entry(id);
    this.#retired.add(digest(bytes));
    bytes.fill(0);
  }

  /** Throws unless the key can go to this state. Lets a caller check a whole set before it changes one key. */
  check(id: number, to: KeyState): void {
    const { state } = this.#entry(id);
    if (NEXT[state] !== to) throw new SecurityError('KEY_STATE', `key ${id} is ${state} and cannot become ${to}`);
  }

  /**
   * Lends the bytes to `fn`. This is the only way to key material: `fn` must not keep or return it.
   * `states` lists the states in which this use is allowed.
   */
  use<T>(id: number, states: readonly KeyState[], fn: (bytes: Uint8Array) => T): T {
    const k = this.#entry(id);
    if (k.state === 'destroyed' || !states.includes(k.state)) throw new SecurityError('KEY_STATE', `key ${id} is ${k.state}`);
    return fn(k.bytes);
  }

  usage(id: number): KeyUse | null { return this.#keys.get(id)?.used ?? null; }
  /** Ties a session key to one SA for good and remembers the highest counter, also after the SA expired. */
  noteUse(id: number, spi: number, counter: bigint): void {
    const k = this.#entry(id);
    if (k.used && k.used.spi !== spi) throw new SecurityError('KEY_IN_USE', `key ${id} belongs to SA ${k.used.spi}`);
    k.used = { spi, highest: k.used && k.used.highest > counter ? k.used.highest : counter, reserved: k.used?.reserved ?? null };
  }
  /** Moves the reserve of a used key forward, never back, and returns it. */
  noteReserve(id: number, upTo: bigint): bigint {
    const k = this.#entry(id);
    if (!k.used) throw new SecurityError('KEY_STATE', `key ${id} was never used`);
    const reserved = k.used.reserved !== null && k.used.reserved > upTo ? k.used.reserved : upTo;
    k.used = { ...k.used, reserved };
    return reserved;
  }

  /** For the snapshot only: neither digests nor fingerprints belong in a view, a log or a state message. */
  fingerprint(id: number): string { return this.use(id, ['pre-active', 'active', 'deactivated'], digest); }
  /** For the snapshot only. */
  retiredDigests(): string[] { return [...this.#retired]; }
  /**
   * Takes over what a snapshot says about keys that are gone. Refuses a store that still holds one of them:
   * its key file is older than the snapshot.
   */
  restoreRetired(digests: readonly string[], destroyed: readonly number[]): void {
    for (const [id, k] of this.#keys) {
      if (k.state !== 'destroyed' && (destroyed.includes(id) || digests.includes(digest(k.bytes)))) throw new SecurityError('KEY_MISMATCH', `key ${id} was destroyed or replaced before the snapshot`);
    }
    for (const d of digests) this.#retired.add(d);
    for (const id of destroyed) this.#keys.set(id, { kind: keyKind(id), state: 'destroyed', bytes: new Uint8Array(KEY_BYTES), publicTraining: false, used: null });
  }

  list(): KeyView[] {
    return [...this.#keys].sort(([a], [b]) => a - b).map(([id, k]) => ({ id, kind: k.kind, state: k.state, publicTraining: k.publicTraining }));
  }
  toJSON(): KeyView[] { return this.list(); }

  #entry(id: number): Entry {
    const k = this.#keys.get(id);
    if (!k) throw new SecurityError('UNKNOWN_KEY', `there is no key ${id}`);
    return k;
  }
  #step(id: number, to: KeyState): void {
    this.check(id, to);
    this.#entry(id).state = to;
  }
}
