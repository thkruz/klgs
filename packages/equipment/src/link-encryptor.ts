import type { Clock } from './context';
import { replaceState } from './restore';

export type EncryptorMode = 'ACTIVE' | 'DISABLED' | 'BYPASSED';
/** Only a GCM link carries an authentication tag; the other two hide the data but cannot prove who sent it. */
export type EncryptorAlgorithm = 'AES-256-GCM' | 'AES-256-CBC' | 'TDES-168';
export type TrafficKeyStatus = 'Valid' | 'Pending Rotation' | 'Mismatch' | 'Expired' | 'Zeroized';

export interface TrafficKey {
  id: string;
  /** Host UTC when the key was loaded, ms. */
  loadedAtMs: number;
  validDays: number;
}

export interface LinkEncryptorState {
  algorithm: EncryptorAlgorithm;
  txMode: EncryptorMode;
  rxMode: EncryptorMode;
  /** null after the unit was zeroized. */
  key: TrafficKey | null;
  /** Replacement is scheduled, whatever life the key has left. */
  isRotationDue: boolean;
  /** The far end works with another key. */
  isFarEndKeyDifferent: boolean;
  /** Host UTC of the last zeroize, ms. */
  zeroizedAtMs: number | null;
}

export type LinkEncryptorCondition =
  | { code: 'zeroized' | 'key-expired' | 'key-mismatch' | 'tx-disabled' | 'tx-bypassed' | 'rx-disabled' | 'rx-bypassed' }
  | { code: 'key-rotation-due'; daysLeft: number };

const DAY_MS = 86_400_000;
/** A key this close to its end asks to be replaced. */
export const KEY_ROTATION_NOTICE_DAYS = 7;

/**
 * The unit that encrypts the uplink and decrypts the downlink with one traffic key. It models the key's life and what
 * the unit reports, not the cipher. Status and life left always follow from the load time, so they cannot disagree.
 */
export class LinkEncryptor {
  readonly state: LinkEncryptorState;

  constructor(
    initial: Partial<LinkEncryptorState>,
    private readonly clock: Pick<Clock, 'nowMs'>,
  ) {
    this.state = { ...LinkEncryptor.defaultState(), ...structuredClone(initial) };
  }

  static defaultState(): LinkEncryptorState {
    return { algorithm: 'AES-256-GCM', txMode: 'ACTIVE', rxMode: 'ACTIVE', key: null, isRotationDue: false, isFarEndKeyDifferent: false, zeroizedAtMs: null };
  }

  /** Loads a key both ends hold. */
  loadKey(id: string, validDays: number): void {
    this.state.key = { id, loadedAtMs: this.clock.nowMs(), validDays };
    this.state.isRotationDue = false;
    this.state.isFarEndKeyDifferent = false;
  }

  /** Dates the loaded key so that it has this many days left from now. */
  setKeyLifeLeftDays(days: number): void {
    const { key } = this.state;
    if (key) key.loadedAtMs = this.clock.nowMs() - (key.validDays - days) * DAY_MS;
  }

  /** Destroys the key and stops both directions. */
  zeroize(): void {
    Object.assign(this.state, { key: null, txMode: 'DISABLED', rxMode: 'DISABLED', isRotationDue: false, isFarEndKeyDifferent: false, zeroizedAtMs: this.clock.nowMs() });
  }

  /** Returns false, and changes nothing, when the unit has no key to work with. */
  setMode(direction: 'tx' | 'rx', mode: EncryptorMode): boolean {
    if (!this.state.key && mode !== 'DISABLED') return false;
    this.state[direction === 'tx' ? 'txMode' : 'rxMode'] = mode;
    return true;
  }

  /** Life left, ms: 0 once expired, null without a key. */
  get keyLifeLeftMs(): number | null {
    const { key } = this.state;
    return key && Math.max(0, key.loadedAtMs + key.validDays * DAY_MS - this.clock.nowMs());
  }

  /** Life left in days as the front panel shows it: a started day counts, 0 means expired or no key. */
  get keyDaysLeft(): number {
    return Math.ceil((this.keyLifeLeftMs ?? 0) / DAY_MS);
  }

  get keyStatus(): TrafficKeyStatus {
    const leftMs = this.keyLifeLeftMs;
    if (leftMs === null) return 'Zeroized';
    if (leftMs === 0) return 'Expired';
    if (this.state.isFarEndKeyDifferent) return 'Mismatch';
    return this.state.isRotationDue || leftMs <= KEY_ROTATION_NOTICE_DAYS * DAY_MS ? 'Pending Rotation' : 'Valid';
  }

  /** The uplink leaves encrypted. */
  get isEncrypting(): boolean {
    return this.state.txMode === 'ACTIVE' && !!this.keyLifeLeftMs;
  }

  /** The downlink comes out readable. */
  get isDecrypting(): boolean {
    return this.state.rxMode === 'ACTIVE' && !!this.keyLifeLeftMs && !this.state.isFarEndKeyDifferent;
  }

  /** The uplink carries an authentication tag. */
  get isTxAuthenticated(): boolean {
    return this.isEncrypting && this.state.algorithm === 'AES-256-GCM';
  }

  /** The downlink's authentication tag checks out. */
  get isRxAuthenticated(): boolean {
    return this.isDecrypting && this.state.algorithm === 'AES-256-GCM';
  }

  conditions(): LinkEncryptorCondition[] {
    const list: LinkEncryptorCondition[] = [];
    const status = this.keyStatus;
    if (status === 'Zeroized') list.push({ code: 'zeroized' });
    else if (status === 'Expired') list.push({ code: 'key-expired' });
    else if (status === 'Mismatch') list.push({ code: 'key-mismatch' });
    else if (status === 'Pending Rotation') list.push({ code: 'key-rotation-due', daysLeft: this.keyDaysLeft });
    if (this.state.txMode !== 'ACTIVE') list.push({ code: this.state.txMode === 'DISABLED' ? 'tx-disabled' : 'tx-bypassed' });
    if (this.state.rxMode !== 'ACTIVE') list.push({ code: this.state.rxMode === 'DISABLED' ? 'rx-disabled' : 'rx-bypassed' });
    return list;
  }

  snapshot(): { state: LinkEncryptorState } {
    return { state: structuredClone(this.state) };
  }

  restore(saved: { state: LinkEncryptorState }): void {
    replaceState(this.state, { ...LinkEncryptor.defaultState(), ...saved.state });
  }
}
