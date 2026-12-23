// The Security Association table: 355.0 sections 3.3 and 4.2, 355.1 section 3.3.
import { SecurityError } from './errors';
import { keyKind, type KeyStore, type KeyView } from './keys';

export type Link = 'tc' | 'tm';
/** The ground sends TC and receives TM; the craft the other way round. */
export type Side = 'ground' | 'craft';
export type SaState = 'null' | 'unkeyed' | 'keyed' | 'operational';

/** TC: a virtual channel and a MAP (0 on a channel without segment headers). TM: a virtual channel. */
export interface Channel { readonly link: Link; readonly scid: number; readonly vcid: number; readonly mapId?: number }

/** 355.1 figure 5-11: a state has two bits, and the ID of a transition is the old state followed by the new one. */
export const SA_STATE_CODE: Readonly<Record<SaState, number>> = { null: 0, unkeyed: 1, keyed: 2, operational: 3 };
const TRANSITION = { create: 0b0001, rekey: 0b0110, start: 0b1011, stop: 0b1110, expire: 0b1001, delete: 0b0100 } as const;
/** Works for a transition ID and for a bare state code, because the low two bits are the state in both. */
export function stateOfStatus(code: number): SaState {
  return (['null', 'unkeyed', 'keyed', 'operational'] as const)[code & 3];
}

export const DEFAULT_WINDOW: Readonly<Record<Link, number>> = { tc: 1024, tm: 1_048_576 };
export const MAX_WINDOW = 0xffff_ffff;
/**
 * The last counter of each link. TC: the 32-bit sequence number. TM: half of the 96-bit IV range; IVs with the top bit
 * set belong to key verification (own rule), so the two uses of one key can never meet in an IV.
 */
export const MAX_COUNTER: Readonly<Record<Link, bigint>> = { tc: (1n << 32n) - 1n, tm: (1n << 95n) - 1n };

export interface SaView {
  readonly spi: number; readonly link: Link; readonly state: SaState; readonly channels: readonly Channel[];
  readonly keyId: number | null;
  /** The last number sent or accepted, in decimal, because JSON has no big integers. */
  readonly counter: string;
  readonly window: number;
  /** What an SA status request answers. */
  readonly status: number;
}

export interface SaSnapshot {
  readonly version: 2;
  readonly side: Side;
  readonly sas: readonly (Omit<SaView, 'counter'> & { readonly next: string; readonly numberSet: boolean })[];
  /** The SA each channel sends with. */
  readonly sending: readonly { readonly channel: Channel; readonly spi: number }[];
  /** Counters of keys, including keys whose SA expired. The fingerprint is one-way and ties the counter to the key bytes. */
  readonly keyUse: readonly { readonly keyId: number; readonly spi: number; readonly next: string; readonly fingerprint: string }[];
  /** One-way digests of keys that must not come back. */
  readonly retiredKeys: readonly string[];
  readonly destroyedKeyIds: readonly number[];
  /** The highest number each TC SPI ever had. */
  readonly peaks: readonly { readonly spi: number; readonly highest: string }[];
  readonly deleted: readonly number[];
}

interface Sa { link: Link; state: SaState; channels: Channel[]; keyId: number | null; counter: bigint; window: number; status: number; saved: boolean; numberSet: boolean }

const whole = (v: number | undefined, max: number): boolean => v !== undefined && Number.isInteger(v) && v >= 0 && v <= max;
export function checkChannel(c: Channel): void {
  const ok = whole(c.scid, 1023) && (c.link === 'tc' ? whole(c.vcid, 63) && whole(c.mapId, 63) : whole(c.vcid, 7) && c.mapId === undefined);
  if (!ok) throw new SecurityError('BAD_CHANNEL', `${channelName(c)} is not a channel`);
}
export function channelName(c: Channel): string {
  return `${c.link} ${c.scid}/${c.vcid}${c.link === 'tc' ? `/${c.mapId}` : ''}`;
}
export function sameChannel(a: Channel, b: Channel): boolean { return channelName(a) === channelName(b); }
/** 355.0 section 4.1.1.2.3 reserves 0 and 65535. */
export function checkSpi(spi: number): void {
  if (!Number.isInteger(spi) || spi < 1 || spi > 65534) throw new SecurityError('BAD_SPI', `${spi} is reserved or out of range as an SPI`);
}
function checkCounter(link: Link, v: bigint): void {
  if (v < 0n || v > MAX_COUNTER[link]) throw new SecurityError('BAD_SEQUENCE', `the number is out of range for ${link}`);
}
function checkWindow(w: number): void {
  if (!Number.isInteger(w) || w < 1 || w > MAX_WINDOW) throw new SecurityError('BAD_WINDOW', `${w} is not a window`);
}
const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);

export class SaTable {
  readonly #sas = new Map<number, Sa>();
  readonly #sending = new Map<string, number>();
  readonly #peaks = new Map<number, bigint>();
  readonly #deleted = new Set<number>();
  constructor(readonly side: Side, readonly keys: KeyStore) {}

  sends(link: Link): boolean { return (this.side === 'ground') === (link === 'tc'); }

  create(spi: number, options: { link: Link; window?: number; counter?: bigint }): void {
    checkSpi(spi);
    if (this.#sas.has(spi)) throw new SecurityError('SA_EXISTS', `SA ${spi} exists`);
    const window = options.window ?? DEFAULT_WINDOW[options.link];
    const counter = options.counter ?? 0n;
    checkWindow(window); checkCounter(options.link, counter);
    this.#sas.set(spi, { link: options.link, state: 'unkeyed', channels: [], keyId: null, counter, window, status: TRANSITION.create, saved: false, numberSet: false });
    this.#deleted.delete(spi);
  }

  /**
   * Gives the SA its key and the number to go on from: the first frame sent has `counter` + 1.
   * A key serves one SA only, and never starts again below a number it was used with.
   */
  rekey(spi: number, options: { keyId: number; counter?: bigint }): void {
    const sa = this.#from(spi, 'unkeyed');
    const { keyId } = options;
    const counter = options.counter ?? 0n;
    checkCounter(sa.link, counter);
    if (keyKind(keyId) !== 'session') throw new SecurityError('BAD_KEY_ID', `key ${keyId} is a master key`);
    const state = this.keys.state(keyId);
    if (state === null) throw new SecurityError('UNKNOWN_KEY', `there is no key ${keyId}`);
    if (state !== 'active') throw new SecurityError('KEY_STATE', `key ${keyId} is ${state}`);
    const use = this.keys.usage(keyId);
    if (use && use.spi === spi && counter < use.highest) throw new SecurityError('IV_REUSE', `key ${keyId} was used up to a higher number`);
    this.keys.noteUse(keyId, spi, counter);
    Object.assign(sa, { keyId, counter, state: 'keyed', status: TRANSITION.rekey, numberSet: false });
    this.#peak(spi, sa);
  }

  /** 355.0 section 5.2 c: a TC SA serves one virtual channel. */
  start(spi: number, channels: readonly Channel[]): void {
    const sa = this.#from(spi, 'keyed');
    if (!channels.length) throw new SecurityError('BAD_CHANNEL', `SA ${spi} needs a channel`);
    channels.forEach((c, i) => {
      checkChannel(c);
      if (c.link !== sa.link) throw new SecurityError('SA_LINK', `SA ${spi} is for ${sa.link}`);
      if (channels.findIndex((o) => sameChannel(o, c)) !== i) throw new SecurityError('BAD_CHANNEL', `${channelName(c)} is there twice`);
      if (c.link === 'tc' && (c.scid !== channels[0].scid || c.vcid !== channels[0].vcid)) throw new SecurityError('BAD_CHANNEL', 'a TC SA serves one virtual channel');
    });
    sa.channels = channels.map(copyChannel);
    sa.state = 'operational';
    sa.status = TRANSITION.start;
    if (this.sends(sa.link)) for (const c of sa.channels) if (!this.#sending.has(channelName(c))) this.#sending.set(channelName(c), spi);
  }

  /** The channels lose this SA. If it was the sending one, another operational SA of the channel takes over. */
  stop(spi: number): void {
    const sa = this.#from(spi, 'operational');
    const { channels } = sa;
    sa.channels = [];
    sa.state = 'keyed';
    sa.status = TRANSITION.stop;
    for (const c of channels) {
      if (this.#sending.get(channelName(c)) !== spi) continue;
      this.#sending.delete(channelName(c));
      const next = this.operationalFor(c)[0];
      if (next !== undefined && this.sends(c.link)) this.#sending.set(channelName(c), next);
    }
  }

  expire(spi: number): void {
    const sa = this.#from(spi, 'keyed');
    sa.keyId = null;
    sa.state = 'unkeyed';
    sa.status = TRANSITION.expire;
  }

  delete(spi: number): void {
    this.#from(spi, 'unkeyed');
    this.#sas.delete(spi);
    this.#deleted.add(spi);
  }

  /** On TM the number is the GCM IV, so it can only go forward. On TC the book lets it go back; that opens old frames to replay. */
  setCounter(spi: number, counter: bigint): void {
    const sa = this.#get(spi);
    checkCounter(sa.link, counter);
    if (sa.keyId !== null) {
      const use = this.keys.usage(sa.keyId);
      if (sa.link === 'tm' && use && counter < use.highest) throw new SecurityError('IV_REUSE', `SA ${spi}: the IV can only go forward`);
      this.keys.noteUse(sa.keyId, spi, counter);
    }
    sa.counter = counter;
    sa.numberSet = true;
    this.#peak(spi, sa);
  }

  setWindow(spi: number, window: number): void {
    checkWindow(window);
    this.#get(spi).window = window;
  }

  has(spi: number): boolean { return this.#sas.has(spi); }
  link(spi: number): Link { return this.#get(spi).link; }
  counter(spi: number): bigint { return this.#get(spi).counter; }
  /** True when `setCounter` changed the number after the last rekey. */
  numberWasSet(spi: number): boolean { return this.#get(spi).numberSet; }
  /** The last transition, or the state itself when no transition is known; 0 for an SPI that never had an SA. */
  status(spi: number): number { return this.#sas.get(spi)?.status ?? (this.#deleted.has(spi) ? TRANSITION.delete : SA_STATE_CODE.null); }
  /** The first SAs of a mission come from its configuration and not from a directive, so their status is the bare state. */
  forgetTransitions(): void { for (const sa of this.#sas.values()) sa.status = SA_STATE_CODE[sa.state]; }
  /** SPIs that hold this key. */
  holders(keyId: number): number[] { return [...this.#sas].filter(([, s]) => s.keyId === keyId).map(([spi]) => spi); }

  /** SPIs that can protect this channel now: operational, with an active key. */
  operationalFor(channel: Channel): number[] { return usable(this.list(), this.keys.list(), channel); }

  /** 355.0 section 4.2.2.2.2: a sending channel uses one SA at a time. */
  sendingSa(channel: Channel): number | null { return this.#sending.get(channelName(channel)) ?? null; }
  /** Switches the channel to another operational SA. */
  sendWith(channel: Channel, spi: number): void {
    if (!this.sends(channel.link)) throw new SecurityError('SA_LINK', `the ${this.side} does not send ${channel.link}`);
    if (!this.operationalFor(channel).includes(spi)) throw new SecurityError('SA_STATE', `SA ${spi} is not operational on ${channelName(channel)}`);
    this.#sending.set(channelName(channel), spi);
  }

  /** Takes the next number for a frame to send (355.0 section 4.2.3.4: add one, then use it). */
  takeNext(spi: number): bigint {
    const sa = this.#get(spi);
    if (!this.sends(sa.link)) throw new SecurityError('SA_LINK', `the ${this.side} does not send ${sa.link}`);
    if (sa.counter >= MAX_COUNTER[sa.link]) throw new SecurityError('SEQUENCE_EXHAUSTED', `SA ${spi} has no numbers left; it needs a new key`);
    const limit = this.#limit(sa);
    if (limit !== null && sa.counter >= limit) throw new SecurityError('RESERVE_USED', `SA ${spi} used all numbers of the last snapshot; save a new one first`);
    this.#advance(spi, sa, sa.counter + 1n);
    return sa.counter;
  }

  /** 355.0 section 4.2.4.3: newer than the last one, and no further ahead than the window. */
  inWindow(spi: number, received: bigint): boolean {
    const sa = this.#get(spi);
    return received > sa.counter && received - sa.counter <= BigInt(sa.window) && received <= MAX_COUNTER[sa.link];
  }
  /** Call only after the MAC and the window are good. */
  accept(spi: number, received: bigint): void {
    if (!this.inWindow(spi, received)) throw new SecurityError('BAD_SEQUENCE', `SA ${spi}: number outside the window`);
    this.#advance(spi, this.#get(spi), received);
  }

  /**
   * What to keep for a restart. Write it together with the key file, and restore only from the newest one.
   *
   * TM on the craft: the snapshot says that `reserve` more numbers are used, and from then on `takeNext` stops at that
   * point. So a restart cannot repeat a GCM IV, if the snapshot is stored before the next frame goes out. `reserve` has no
   * default there, a smaller one never takes numbers back, and 0 stops an SA at once. Save a new snapshot before
   * `reserveLeft` is 0. An SA that was never saved has no bound: save before its first frame.
   *
   * TC on the ground: `next` is the exact next number and `takeNext` has no bound. Save after every number taken and
   * before the frame goes out. Without that a restart repeats a number, and the craft refuses the frame as a replay.
   */
  snapshot(options: { reserve?: number } = {}): SaSnapshot {
    const { reserve } = options;
    if (reserve === undefined && this.sends('tm')) throw new RangeError('a side that sends TM needs a reserve');
    if (reserve !== undefined && (!Number.isSafeInteger(reserve) || reserve < 0)) throw new RangeError('the reserve is a whole number');
    const live = this.keys.list().filter((k) => k.state !== 'destroyed' && this.keys.usage(k.id));
    if (this.sends('tm')) {
      // Every used key gets a bound, also one whose SA expired, because the same SA can take that key again.
      for (const { id } of live) {
        const { spi, highest } = this.keys.usage(id)!;
        const sa = this.#sas.get(spi);
        const ahead = sa?.link === 'tm' && sa.keyId === id ? BigInt(reserve ?? 0) : 0n;
        const to = highest + ahead;
        this.keys.noteReserve(id, to > MAX_COUNTER.tm ? MAX_COUNTER.tm : to);
      }
      for (const sa of this.#sas.values()) sa.saved = true;
    }
    return {
      version: 2, side: this.side,
      sas: this.list().map(({ counter, ...v }) => {
        const sa = this.#get(v.spi);
        return { ...v, next: String((this.#limit(sa) ?? BigInt(counter)) + 1n), numberSet: sa.numberSet };
      }),
      sending: [...this.#sending].flatMap(([name, spi]) => {
        const channel = this.#sas.get(spi)?.channels.find((c) => channelName(c) === name);
        return channel ? [{ channel: copyChannel(channel), spi }] : [];
      }),
      keyUse: live.map(({ id }) => {
        const { spi, highest, reserved } = this.keys.usage(id)!;
        return { keyId: id, spi, next: String(max(highest, reserved ?? 0n) + 1n), fingerprint: this.keys.fingerprint(id) };
      }),
      peaks: [...this.#peaks].map(([spi, highest]) => ({ spi, highest: String(highest) })),
      deleted: [...this.#deleted],
      retiredKeys: this.keys.retiredDigests(),
      destroyedKeyIds: this.keys.list().filter((k) => k.state === 'destroyed').map((k) => k.id),
    };
  }

  /** Numbers left before `takeNext` stops and asks for a new snapshot. Null for an SA without such a bound: TC, received TM, without a key, or never saved. */
  reserveLeft(spi: number): number | null {
    const sa = this.#get(spi);
    const limit = this.#limit(sa);
    return limit === null ? null : Number(max(0n, limit - sa.counter));
  }

  /**
   * Rebuilds a table over a store that already holds the keys. KEY_MISMATCH means that the keys are not those of the
   * snapshot: the two sides then need a resynchronization. After an error, throw the key store away too.
   * The craft must save a new snapshot before it sends: the old one covers no more numbers.
   */
  static restore(snapshot: SaSnapshot, keys: KeyStore): SaTable {
    if (snapshot.version !== 2 || (snapshot.side !== 'ground' && snapshot.side !== 'craft')) throw new SecurityError('MALFORMED', 'not an SA snapshot of version 2');
    const { keyUse, retiredKeys, destroyedKeyIds } = snapshot;
    if (![keyUse, retiredKeys, destroyedKeyIds].every(Array.isArray) || ![...keyUse.map((u) => u.fingerprint), ...retiredKeys].every((d) => typeof d === 'string' && /^[0-9a-f]{64}$/.test(d))) {
      throw new SecurityError('MALFORMED', 'the snapshot has no key fingerprints');
    }
    const table = new SaTable(snapshot.side, keys);
    for (const u of keyUse) {
      const state = keys.state(u.keyId);
      if (state === null || state === 'destroyed') throw new SecurityError('KEY_MISMATCH', `key ${u.keyId} of the snapshot is not there`);
      if (keys.fingerprint(u.keyId) !== u.fingerprint) throw new SecurityError('KEY_MISMATCH', `key ${u.keyId} is not the key of the snapshot`);
    }
    keys.restoreRetired(retiredKeys, destroyedKeyIds);
    for (const u of keyUse) {
      const last = decimal(u.next) - 1n;
      if (last < 0n) throw new SecurityError('MALFORMED', 'a number of the snapshot is out of range');
      keys.noteUse(u.keyId, u.spi, last);
      if (table.sends('tm')) keys.noteReserve(u.keyId, last);
    }
    for (const p of snapshot.peaks) { checkSpi(p.spi); table.#peaks.set(p.spi, decimal(p.highest)); }
    for (const spi of snapshot.deleted) table.#deleted.add(spi);
    for (const s of snapshot.sas) {
      if (s.link !== 'tc' && s.link !== 'tm') throw new SecurityError('MALFORMED', 'an SA without a link');
      table.create(s.spi, { link: s.link, window: s.window, counter: decimal(s.next) - 1n });
      const sa = table.#get(s.spi);
      const keyed = s.state === 'keyed' || s.state === 'operational';
      if ((!keyed && s.state !== 'unkeyed') || keyed !== (s.keyId !== null)) throw new SecurityError('MALFORMED', `SA ${s.spi}: state and key do not agree`);
      if (s.keyId !== null) {
        if (!keys.has(s.keyId)) throw new SecurityError('UNKNOWN_KEY', `SA ${s.spi} needs key ${s.keyId}`);
        if (keys.state(s.keyId) !== 'destroyed' && keys.usage(s.keyId)?.spi !== s.spi) throw new SecurityError('MALFORMED', `SA ${s.spi}: no use of key ${s.keyId} is known`);
        keys.noteUse(s.keyId, s.spi, sa.counter);
        sa.keyId = s.keyId;
        sa.state = 'keyed';
        if (s.state === 'operational') table.start(s.spi, s.channels);
      }
      sa.status = s.status & 0xf;
      sa.saved = true;
      sa.numberSet = s.numberSet;
      if (sa.counter > 0n) table.#peak(s.spi, sa);
    }
    for (const { channel, spi } of snapshot.sending) if (table.operationalFor(channel).includes(spi)) table.sendWith(channel, spi);
    return table;
  }

  list(): SaView[] {
    return [...this.#sas].sort(([a], [b]) => a - b).map(([spi, s]) => ({
      spi, link: s.link, state: s.state, channels: s.channels.map(copyChannel), keyId: s.keyId, counter: String(s.counter), window: s.window, status: s.status,
    }));
  }
  toJSON(): { side: Side; sas: SaView[] } { return { side: this.side, sas: this.list() }; }

  #get(spi: number): Sa {
    const sa = this.#sas.get(spi);
    if (!sa) throw new SecurityError('UNKNOWN_SA', `there is no SA ${spi}`);
    return sa;
  }
  #from(spi: number, state: SaState): Sa {
    const sa = this.#get(spi);
    if (sa.state !== state) throw new SecurityError('SA_STATE', `SA ${spi} is ${sa.state}, not ${state}`);
    return sa;
  }
  /** The last number a TM SA may send. An SA that was saved before it got its key has no numbers until the next snapshot. */
  #limit(sa: Sa): bigint | null {
    if (sa.link !== 'tm' || !this.sends('tm') || sa.keyId === null || this.keys.state(sa.keyId) === 'destroyed') return null;
    return this.keys.usage(sa.keyId)?.reserved ?? (sa.saved ? sa.counter : null);
  }
  #advance(spi: number, sa: Sa, to: bigint): void {
    if (sa.keyId !== null) this.keys.noteUse(sa.keyId, spi, to);
    sa.counter = to;
    this.#peak(spi, sa);
  }
  #peak(spi: number, sa: Sa): void {
    if (sa.link === 'tc') this.#peaks.set(spi, max(this.#peaks.get(spi) ?? 0n, sa.counter));
  }
}

function copyChannel(c: Channel): Channel {
  return c.link === 'tc' ? { link: 'tc', scid: c.scid, vcid: c.vcid, mapId: c.mapId } : { link: 'tm', scid: c.scid, vcid: c.vcid };
}
function decimal(s: string): bigint {
  if (typeof s !== 'string' || !/^\d{1,30}$/.test(s)) throw new SecurityError('MALFORMED', 'a number of the snapshot is not decimal');
  return BigInt(s);
}

function usable(sas: readonly SaView[], keys: readonly KeyView[], channel: Channel): number[] {
  return sas.filter((s) => s.state === 'operational' && s.channels.some((c) => sameChannel(c, channel)) && keys.some((k) => k.id === s.keyId && k.state === 'active')).map((s) => s.spi);
}

export type SaAction =
  | { readonly do: 'stop' | 'expire' | 'delete'; readonly spi: number }
  | { readonly do: 'deactivate-keys'; readonly keyIds: readonly number[] };

/**
 * True when the channel has a working SA now and would have none after the action. Nothing changes.
 * `confirmed` limits the count to SPIs that the other side is known to have operational.
 */
export function leavesWithoutSa(sas: readonly SaView[], keys: readonly KeyView[], channel: Channel, action: SaAction, confirmed?: ReadonlySet<number>): boolean {
  const now = usable(sas, keys, channel).filter((spi) => !confirmed || confirmed.has(spi));
  const lost = (spi: number): boolean => (action.do === 'deactivate-keys'
    ? sas.some((s) => s.spi === spi && s.keyId !== null && action.keyIds.includes(s.keyId))
    : action.spi === spi);
  return now.length > 0 && now.every(lost);
}
