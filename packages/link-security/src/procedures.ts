// The two ends of the extended procedures (355.1 sections 3 and 4): the initiator on the ground, the recipient on the craft.
import { concat, readUint, uint } from './bytes';
import { IV_BYTES, KEY_BYTES, aesCmac, gcmOpen, gcmSeal, sameMac, systemRandom, type RandomSource } from './crypto';
import { CHALLENGE_BYTES, MAX_LOG_EVENTS, MAX_OTAR_KEYS, MAX_VERIFY_KEYS, decodeEp, encodeEp, hasReply, type EpKind, type EpPdu, type LogEvent } from './ep';
import { SecurityError, type SecurityErrorCode } from './errors';
import { SecurityMonitor, encodeFsr } from './fsr';
import { freshKey } from './key-file';
import { keyKind, type KeyStore } from './keys';
import type { ProcessResult } from './sdls';
import { MAX_COUNTER, channelName, checkSpi, leavesWithoutSa, sameChannel, stateOfStatus, type Channel, type Link, type SaAction, type SaState, type SaTable } from './sa';

type Of<K extends EpKind> = Extract<EpPdu, { kind: K }>;
type ChangeCommand = Exclude<EpPdu, { kind: `${string}-reply` | 'otar' | 'verify-keys' }>;
/** A command without its own method on the initiator. */
export type EpCommand = ChangeCommand;

function distinct(ids: readonly number[]): void {
  if (new Set(ids).size !== ids.length) throw new SecurityError('BAD_KEY_ID', 'a key ID is there twice');
}

/** The changes that both ends make in the same way. Everything is checked before the first change. */
function change(sas: SaTable, p: ChangeCommand): void {
  const { keys } = sas;
  if ('link' in p) {
    checkSpi(p.spi);
    if (p.kind !== 'create-sa' && sas.has(p.spi) && sas.link(p.spi) !== p.link) throw new SecurityError('SA_LINK', `SA ${p.spi} is not for ${p.link}`);
  }
  // An SA near the end of its numbers could not be repaired with a smaller one, so no procedure may set a number there.
  if ((p.kind === 'set-arsn' || p.kind === 'rekey-sa') && p.counter > MAX_COUNTER[p.link] / 2n) throw new SecurityError('BAD_SEQUENCE', 'the number is in the upper half of its range');
  switch (p.kind) {
    case 'activate-keys': distinct(p.keyIds); p.keyIds.forEach((id) => keys.check(id, 'active')); p.keyIds.forEach((id) => keys.activate(id)); break;
    case 'deactivate-keys': distinct(p.keyIds); p.keyIds.forEach((id) => keys.check(id, 'deactivated')); p.keyIds.forEach((id) => keys.deactivate(id)); break;
    case 'destroy-keys': distinct(p.keyIds); p.keyIds.forEach((id) => keys.check(id, 'destroyed')); p.keyIds.forEach((id) => keys.destroy(id)); break;
    case 'create-sa': sas.create(p.spi, { link: p.link, window: p.window, counter: p.counter }); break;
    case 'rekey-sa': sas.rekey(p.spi, { keyId: p.keyId, counter: p.counter }); break;
    case 'start-sa': sas.start(p.spi, p.channels); break;
    case 'stop-sa': sas.stop(p.spi); break;
    case 'expire-sa': sas.expire(p.spi); break;
    case 'delete-sa': sas.delete(p.spi); break;
    case 'set-arsn': sas.setCounter(p.spi, p.counter); break;
    case 'set-arsn-window': sas.setWindow(p.spi, p.window); break;
    default: break;
  }
}

const MASTER_USE = ['pre-active', 'active'] as const;
/** 355.1 section 3.2.3.1: a pre-active master key becomes active when it is first used. */
function masterUsed(keys: KeyStore, id: number): void { if (keys.state(id) === 'pre-active') keys.activate(id); }
function checkMaster(id: number): void { if (keyKind(id) !== 'master') throw new SecurityError('BAD_KEY_ID', `key ${id} is not a master key`); }

/** Refuses a set of new keys before any is stored. A key that is active or that an SA holds cannot be replaced (own rule). */
function checkNewKeys(sas: SaTable, entries: readonly { id: number; bytes: Uint8Array }[]): void {
  distinct(entries.map((e) => e.id));
  entries.forEach(({ id, bytes }, i) => {
    if (keyKind(id) !== 'session') throw new SecurityError('BAD_KEY_ID', `key ${id} is not a session key`);
    if (sas.keys.state(id) === 'active') throw new SecurityError('KEY_STATE', `key ${id} is active`);
    if (sas.holders(id).length) throw new SecurityError('KEY_IN_USE', `key ${id} is in use by SA ${sas.holders(id)[0]}`);
    if (sas.keys.holderOf(bytes) !== null || sas.keys.isRetired(bytes) || entries.some((o, j) => j < i && sameMac(o.bytes, bytes))) throw new SecurityError('DUPLICATE_KEY', `key ${id} repeats a key`);
  });
}

export type EpReply =
  | { readonly kind: 'verify-keys-reply'; readonly keys: readonly { keyId: number; ok: boolean }[] }
  | { readonly kind: 'sa-status-reply'; readonly spi: number; readonly status: number; readonly state: SaState }
  | Exclude<EpPdu, { kind: 'verify-keys-reply' | 'sa-status-reply' }>;

/**
 * The ground end. A method changes the ground's own keys and SAs first and returns the PDU to send, as the book orders it.
 * Most procedures have no reply, so an SA counts as confirmed only after an SA status reply.
 */
export class EpInitiator {
  readonly keys: KeyStore;
  readonly #random: RandomSource;
  readonly #waiting = new Map<string, number>();
  #challenges = new Map<number, Uint8Array>();
  readonly #craft = new Map<number, SaState>();
  constructor(readonly sas: SaTable, options: { random?: RandomSource } = {}) {
    this.keys = sas.keys;
    this.#random = options.random ?? systemRandom;
  }

  /** Makes new session keys, stores them as pre-active and wraps them for the craft (annex D4.3.1). */
  otar(masterKeyId: number, keyIds: readonly number[]): Uint8Array {
    checkMaster(masterKeyId);
    if (!keyIds.length || keyIds.length > MAX_OTAR_KEYS) throw new RangeError(`OTAR takes 1 to ${MAX_OTAR_KEYS} keys`);
    const entries: { id: number; bytes: Uint8Array }[] = [];
    for (const id of keyIds) entries.push({ id, bytes: freshKey(this.#random, (b) => this.keys.holderOf(b) !== null || this.keys.isRetired(b) || entries.some((e) => sameMac(e.bytes, b))) });
    checkNewKeys(this.sas, entries);
    const iv = this.#random(IV_BYTES);
    const plain = concat(...entries.flatMap((e) => [uint(e.id, 2), e.bytes]));
    const { ciphertext, mac } = this.keys.use(masterKeyId, MASTER_USE, (key) => gcmSeal(key, iv, plain));
    const pdu = encodeEp({ kind: 'otar', masterKeyId, iv, sealed: ciphertext, mac });
    masterUsed(this.keys, masterKeyId);
    for (const e of entries) this.keys.put(e.id, e.bytes);
    wipe(plain, ...entries.map((e) => e.bytes));
    return pdu;
  }

  /** Asks the craft to prove that it holds these keys (section 3.2.3.5). Only the last request is open. */
  verifyKeys(keyIds: readonly number[]): Uint8Array {
    distinct(keyIds);
    if (!keyIds.length || keyIds.length > MAX_VERIFY_KEYS) throw new RangeError(`verification takes 1 to ${MAX_VERIFY_KEYS} keys`);
    for (const id of keyIds) {
      if (keyKind(id) !== 'session') throw new SecurityError('BAD_KEY_ID', `key ${id} is not a session key`);
      this.keys.use(id, ['active'], () => undefined);
    }
    const asked = keyIds.map((keyId) => ({ keyId, challenge: this.#random(CHALLENGE_BYTES) }));
    this.#challenges = new Map(asked.map((k) => [k.keyId, k.challenge]));
    return encodeEp({ kind: 'verify-keys', keys: asked });
  }

  /** `repeat` builds the PDU again after a loss, without a second change on this side. */
  send(command: EpCommand, options: { repeat?: boolean } = {}): Uint8Array {
    if (command.kind.endsWith('-reply')) throw new SecurityError('UNSUPPORTED', 'a reply is not a command');
    const pdu = encodeEp(command);
    if (!options.repeat) change(this.sas, command);
    if ('link' in command && !hasReply(command.kind)) {
      this.#craft.delete(command.spi);
      this.#waiting.delete(waitKey({ kind: 'sa-status', link: command.link, spi: command.spi }));
    }
    if (hasReply(command.kind)) this.#waiting.set(waitKey(command), (this.#waiting.get(waitKey(command)) ?? 0) + 1);
    return pdu;
  }

  /** Reads a reply. One that nobody asked for is refused. */
  receive(bytes: Uint8Array): EpReply {
    const p = decodeEp(bytes);
    if (p.kind === 'verify-keys-reply') return this.#verified(p);
    const name = p.kind.endsWith('-reply') ? waitKey(p) : '';
    const open = this.#waiting.get(name) ?? 0;
    if (!open) throw new SecurityError('UNEXPECTED_REPLY', `no request is open for ${p.kind}`);
    if (open === 1) this.#waiting.delete(name); else this.#waiting.set(name, open - 1);
    if (p.kind !== 'sa-status-reply') return p;
    const state = stateOfStatus(p.status);
    this.#craft.set(p.spi, state);
    return { kind: p.kind, spi: p.spi, status: p.status, state };
  }

  /** What the craft last reported about an SA, and null after any later change. */
  craftState(spi: number): SaState | null { return this.#craft.get(spi) ?? null; }
  /** For `leavesWithoutSa` and before switching: SPIs the craft reported as operational. */
  confirmedOperational(): Set<number> { return new Set([...this.#craft].filter(([, s]) => s === 'operational').map(([spi]) => spi)); }
  toJSON(): object { return { sas: this.sas, keys: this.keys, craft: Object.fromEntries(this.#craft) }; }

  #verified(p: Of<'verify-keys-reply'>): EpReply {
    if (!this.#challenges.size) throw new SecurityError('UNEXPECTED_REPLY', 'no key verification is open');
    const keys = [...this.#challenges].map(([keyId, challenge]) => {
      const answer = p.keys.filter((k) => k.keyId === keyId);
      const ok = answer.length === 1 && this.keys.state(keyId) === 'active' && this.keys.use(keyId, ['active'], (key) => {
        const plain = gcmOpen(key, answer[0].iv, answer[0].sealed, answer[0].mac);
        return plain !== null && sameMac(plain, challenge);
      });
      return { keyId, ok };
    });
    this.#challenges = new Map();
    return { kind: p.kind, keys };
  }
}

function waitKey(p: { kind: EpKind; spi?: number; link?: Link }): string {
  return `${p.kind.replace(/-reply$/, '')} ${p.link ?? ''} ${p.spi ?? ''}`;
}
function wipe(...parts: Uint8Array[]): void { for (const p of parts) p.fill(0); }

/** Tags of log events. They are ours: the book leaves the event list to the mission. */
/** The baseline modes have no padding, so a padding error has no tag. */
export const LogTag = { badSa: 1, badMac: 2, badSequence: 3, procedureRefused: 4 } as const;
const FRAME_TAG = { 'bad-spi': LogTag.badSa, 'bad-mac': LogTag.badMac, 'bad-sequence': LogTag.badSequence } as const;

const DEFAULT_LOG_EVENTS = 64;

export type EpOutcome =
  | { readonly done: true; readonly kind: EpKind; readonly reply: Uint8Array | null }
  | { readonly done: false; readonly kind: EpKind | null; readonly code: SecurityErrorCode; readonly reason: string };

export interface EpRecipientOptions {
  random?: RandomSource;
  log?: readonly LogEvent[];
  /** Events the log holds before the oldest goes. */
  logCapacity?: number;
  /**
   * Channels that must keep a working SA (own rule). Refused is a command that takes their last one, that sets the number
   * or window of an SA that serves them or could (a standby has no channel yet), or that starts an unfit SA on them.
   * An SA with wrong numbers can only be repaired by a resynchronization.
   */
  mustWork?: readonly Channel[];
  monitor?: SecurityMonitor;
  selfTest?: () => boolean;
}

/** The craft end. */
export class EpRecipient {
  readonly keys: KeyStore;
  readonly monitor: SecurityMonitor;
  readonly #random: RandomSource;
  readonly #capacity: number;
  readonly #mustWork: readonly Channel[];
  readonly #selfTest: () => boolean;
  #log: LogEvent[];
  constructor(readonly sas: SaTable, options: EpRecipientOptions = {}) {
    this.keys = sas.keys;
    this.monitor = options.monitor ?? new SecurityMonitor();
    this.#random = options.random ?? systemRandom;
    this.#capacity = Math.max(1, Math.min(options.logCapacity ?? DEFAULT_LOG_EVENTS, MAX_LOG_EVENTS));
    this.#mustWork = options.mustWork ?? [];
    this.#selfTest = options.selfTest ?? cryptoSelfTest;
    this.#log = (options.log ?? []).slice(-this.#capacity);
  }

  /** Call with every result of `processSecurity`: it feeds the report and the log. */
  noteFrame(result: Pick<ProcessResult, 'status' | 'spi' | 'counter'>): void {
    this.monitor.note(result);
    if (result.status !== 'ok' && result.status !== 'bad-padding') this.#record(FRAME_TAG[result.status], result.spi, Number(result.counter & 0xffff_ffffn));
  }
  fsr(): Uint8Array { return encodeFsr(this.monitor.report); }
  get log(): readonly LogEvent[] { return this.#log; }

  /**
   * Runs one command. `via` is the SPI of the SA that protected the frame it came in, or null for an unprotected one,
   * which 355.1 section 4.3.1.1 does not allow. A refused command changes nothing and has no reply.
   */
  receive(bytes: Uint8Array, via: number | null): EpOutcome {
    let kind: EpKind | null = null;
    try {
      if (via === null) throw new SecurityError('UNPROTECTED', 'a command needs a protected channel');
      const p = decodeEp(bytes);
      kind = p.kind;
      const reply = this.#run(p);
      return { done: true, kind, reply: reply && encodeEp(reply) };
    } catch (e) {
      if (!(e instanceof SecurityError)) throw e;
      this.#record(LogTag.procedureRefused, 0, bytes[0] ?? 0);
      return { done: false, kind, code: e.code, reason: e.message };
    }
  }

  toJSON(): object { return { sas: this.sas, keys: this.keys, report: this.monitor, log: this.#log }; }

  #run(p: EpPdu): EpPdu | null {
    switch (p.kind) {
      case 'otar': this.#otar(p); return null;
      case 'verify-keys': return this.#verify(p);
      case 'key-inventory': return {
        kind: 'key-inventory-reply', keys: this.keys.list().filter((k) => k.id >= p.first && k.id <= p.last).map((k) => ({ keyId: k.id, state: k.state })),
      };
      case 'sa-status': this.#sameLink(p); return { kind: 'sa-status-reply', link: p.link, spi: p.spi, status: this.sas.status(p.spi) };
      case 'read-arsn': this.#sameLink(p); return { kind: 'read-arsn-reply', link: p.link, spi: p.spi, counter: this.sas.counter(p.spi) };
      case 'ping': return { kind: 'ping-reply' };
      case 'log-status': return { kind: 'log-status-reply', ...this.#fill() };
      case 'dump-log': return { kind: 'dump-log-reply', events: this.#log };
      case 'erase-log': this.#log = []; return { kind: 'erase-log-reply', ...this.#fill() };
      case 'self-test': return { kind: 'self-test-reply', ok: this.#selfTest() };
      case 'reset-alarm': this.monitor.resetAlarm(); return null;
      case 'verify-keys-reply': case 'key-inventory-reply': case 'sa-status-reply': case 'read-arsn-reply': case 'ping-reply':
      case 'log-status-reply': case 'dump-log-reply': case 'erase-log-reply': case 'self-test-reply':
        throw new SecurityError('UNSUPPORTED', 'a reply is not a command');
      default: this.#checkMustWork(p); change(this.sas, p); return null;
    }
  }

  #checkMustWork(p: ChangeCommand): void {
    const action: SaAction | null = p.kind === 'stop-sa' ? { do: 'stop', spi: p.spi } : p.kind === 'deactivate-keys' ? { do: 'deactivate-keys', keyIds: p.keyIds } : null;
    const lost = action && this.#mustWork.find((c) => leavesWithoutSa(this.sas.list(), this.keys.list(), c, action));
    if (lost) throw new SecurityError('NO_SA', `this would leave ${channelName(lost)} without a working SA`);
    if ((p.kind === 'set-arsn' || p.kind === 'set-arsn-window') && this.sas.has(p.spi)) {
      const { link, channels } = this.sas.list().find((s) => s.spi === p.spi)!;
      const kept = this.#mustWork.find((c) => (channels.length ? channels.some((o) => sameChannel(o, c)) : c.link === link));
      if (kept) throw new SecurityError('NO_SA', `SA ${p.spi} serves ${channelName(kept)} or could; its number and window stay`);
    }
    if (p.kind === 'start-sa' && this.sas.has(p.spi)) this.#checkFit(p);
  }

  /**
   * An SA that starts beside the working one could replace it, so it must be as good. This catches a bad window from
   * Create SA, a bad number from Rekey SA, and a number set while the SA served another channel. Expire and Delete need
   * no check: they only take a stopped SA. The craft cannot see that the ground holds another key or number, so the
   * ground verifies the key and sends a frame over the new SA before it stops the old one.
   */
  #checkFit(p: Of<'start-sa'>): void {
    const list = this.sas.list();
    const window = list.find((s) => s.spi === p.spi)!.window;
    for (const kept of this.#mustWork.filter((c) => p.channels.some((o) => sameChannel(o, c)))) {
      const working = list.filter((s) => this.sas.operationalFor(kept).includes(s.spi));
      if (!working.length) continue;
      const fit = !this.sas.numberWasSet(p.spi) && this.sas.counter(p.spi) <= MAX_COUNTER[p.link] / 2n && window >= Math.min(...working.map((s) => s.window));
      if (!fit) throw new SecurityError('NO_SA', `SA ${p.spi} is not fit for ${channelName(kept)}: rekey it, with a low number and a full window`);
    }
  }

  #sameLink(p: { spi: number; link: Link }): void {
    if (this.sas.has(p.spi) && this.sas.link(p.spi) !== p.link) throw new SecurityError('SA_LINK', `SA ${p.spi} is not for ${p.link}`);
  }

  #otar(p: Of<'otar'>): void {
    checkMaster(p.masterKeyId);
    const plain = this.keys.use(p.masterKeyId, MASTER_USE, (key) => gcmOpen(key, p.iv, p.sealed, p.mac));
    if (!plain) throw new SecurityError('AUTHENTICATION', 'the wrapped keys do not match their MAC');
    const entries: { id: number; bytes: Uint8Array }[] = [];
    for (let at = 0; at < plain.length; at += 2 + KEY_BYTES) entries.push({ id: Number(readUint(plain.subarray(at, at + 2))), bytes: plain.subarray(at + 2, at + 2 + KEY_BYTES) });
    try {
      checkNewKeys(this.sas, entries);
      masterUsed(this.keys, p.masterKeyId);
      for (const e of entries) this.keys.put(e.id, e.bytes);
    } finally { wipe(plain); }
  }

  /** Section 3.2.3.5: the keys are active on both sides. One that is not refuses the whole request. */
  #verify(p: Of<'verify-keys'>): EpPdu {
    distinct(p.keys.map((k) => k.keyId));
    for (const { keyId } of p.keys) if (keyKind(keyId) !== 'session') throw new SecurityError('BAD_KEY_ID', `key ${keyId} is not a session key`);
    return { kind: 'verify-keys-reply', keys: p.keys.map(({ keyId, challenge }) => {
      const iv = this.#random(IV_BYTES).slice();
      // Frame IVs of the same key stay below this bit (see MAX_COUNTER), so the two never meet.
      iv[0] |= 0x80;
      const { ciphertext, mac } = this.keys.use(keyId, ['active'], (key) => gcmSeal(key, iv, challenge));
      return { keyId, iv, sealed: ciphertext, mac };
    }) };
  }

  #fill(): { events: number; space: number } { return { events: this.#log.length, space: this.#capacity - this.#log.length }; }
  /** A full log drops its oldest event. */
  #record(tag: number, spi: number, number: number): void { this.#log = [...this.#log, { tag, spi, number }].slice(-this.#capacity); }
}

/** Known answer of NIST SP 800-38B example D.3 for the empty message, then a GCM round trip and a forged MAC. */
export function cryptoSelfTest(): boolean {
  const key = uint(0x603deb1015ca71be2b73aef0857d77811f352c073b6108d72d9810a30914dff4n, KEY_BYTES);
  if (readUint(aesCmac(key, new Uint8Array(0))) !== 0x028962f61b7bf89efc6b551f4667d983n) return false;
  const iv = new Uint8Array(IV_BYTES);
  const { ciphertext, mac } = gcmSeal(key, iv, key);
  const back = gcmOpen(key, iv, ciphertext, mac);
  mac[0] ^= 1;
  return back !== null && sameMac(back, key) && gcmOpen(key, iv, ciphertext, mac) === null;
}

