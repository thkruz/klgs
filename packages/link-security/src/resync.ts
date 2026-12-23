// Building both ends from a key file. The simulator uses this outside the space link: at the start of a mission, and when
// one side lost its state.
import { systemRandom, type RandomSource } from './crypto';
import { SecurityError } from './errors';
import { freshKey, type KeyFile } from './key-file';
import { KeyStore } from './keys';
import { MAX_COUNTER, SaTable, type Channel, type Link, type SaSnapshot, type Side } from './sa';

/** One SA of the mission. Without a key it starts as an unkeyed standby. */
export interface SaPlan { readonly spi: number; readonly link: Link; readonly keyId: number | null; readonly channels: readonly Channel[]; readonly window?: number }

function build(side: Side, keys: KeyStore, plan: readonly SaPlan[], tcCounter: (spi: number) => bigint): SaTable {
  const table = new SaTable(side, keys);
  for (const p of plan) {
    const counter = p.link === 'tc' ? tcCounter(p.spi) : 0n;
    table.create(p.spi, { link: p.link, window: p.window, counter });
    if (p.keyId === null) continue;
    table.rekey(p.spi, { keyId: p.keyId, counter });
    table.start(p.spi, p.channels);
  }
  table.forgetTransitions();
  return table;
}

/** The first keys and SAs of one side. */
export function provision(side: Side, file: KeyFile, plan: readonly SaPlan[]): SaTable {
  return build(side, KeyStore.fromFile(file), plan, () => 0n);
}

/** The highest TC number of each SPI in what is left of both sides, also for SAs that expired or were deleted. */
export function highestTcNumbers(...known: readonly SaSnapshot[]): Map<number, bigint> {
  const out = new Map<number, bigint>();
  for (const s of known) for (const p of s.peaks) if (BigInt(p.highest) > (out.get(p.spi) ?? -1n)) out.set(p.spi, BigInt(p.highest));
  return out;
}

export interface ResyncOptions {
  readonly file: KeyFile;
  readonly plan: readonly SaPlan[];
  /** Give every state that still exists, of both sides. */
  readonly highestTc: ReadonlyMap<number, bigint>;
  /** How far past the highest number TC goes on. It covers frames that were sent and that no side remembers. */
  readonly margin?: number;
  /** The old stores, so that no new TM key repeats one of theirs. */
  readonly oldKeys?: readonly KeyStore[];
  readonly random?: RandomSource;
}

/**
 * Gives both sides the first keys and SAs again. The file's TC keys may have been used before, so their numbers go on past
 * the highest known one and old frames stay refused. Each TM key gets new random bytes under its ID, because an IV
 * of the file's key may have been used already.
 */
export function resynchronize(options: ResyncOptions): { ground: SaTable; craft: SaTable } {
  const { file, plan, highestTc } = options;
  const random = options.random ?? systemRandom;
  const margin = BigInt(options.margin ?? 1024);
  if (margin < 0n) throw new RangeError('the margin is not negative');
  const keys = [KeyStore.fromFile(file), KeyStore.fromFile(file)] as const;
  const taken = (b: Uint8Array): boolean => [...keys, ...(options.oldKeys ?? [])].some((k) => k.holderOf(b) !== null);
  for (const keyId of new Set(plan.flatMap((p) => (p.link === 'tm' && p.keyId !== null ? [p.keyId] : [])))) {
    if (!file.ids.includes(keyId)) throw new SecurityError('UNKNOWN_KEY', `the key file has no key ${keyId}`);
    if (plan.some((p) => p.link === 'tc' && p.keyId === keyId)) throw new SecurityError('KEY_IN_USE', `key ${keyId} serves two SAs`);
    const bytes = freshKey(random, taken);
    for (const store of keys) store.put(keyId, bytes, { state: 'active' });
    bytes.fill(0);
  }
  const counter = (spi: number): bigint => {
    const last = highestTc.get(spi);
    const next = last === undefined ? 0n : last + margin;
    if (next >= MAX_COUNTER.tc) throw new SecurityError('SEQUENCE_EXHAUSTED', `SA ${spi} has no numbers left with the first key`);
    return next;
  };
  return { ground: build('ground', keys[0], plan, counter), craft: build('craft', keys[1], plan, counter) };
}
