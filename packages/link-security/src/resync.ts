// Building both ends from a key file. The simulator uses this outside the space link: at the start of a mission, and when
// one side lost its state.
import { systemRandom, type RandomSource } from './crypto';
import { SecurityError } from './errors';
import { freshKey, type KeyFile } from './key-file';
import { KeyStore } from './keys';
import { SaTable, type Channel, type Link, type SaSnapshot, type Side } from './sa';

/** One SA of the mission. Without a key it starts as an unkeyed standby. */
export interface SaPlan { readonly spi: number; readonly link: Link; readonly keyId: number | null; readonly channels: readonly Channel[]; readonly window?: number }

/**
 * The SAs of a mission with these channels: up commands (1), key procedures (2) and SAFE (4), down live (17), playback (18)
 * and images (19). The standby of SPI n is n + 10. It has no key until the first key change.
 */
export function missionPlan(scid: number): SaPlan[] {
  const tc = (vcid: number, mapId: number): Channel => ({ link: 'tc', scid, vcid, mapId }), tm = (vcid: number): Channel => ({ link: 'tm', scid, vcid });
  const first: SaPlan[] = [
    { spi: 1, link: 'tc', keyId: 128, channels: [tc(0, 0)] }, { spi: 2, link: 'tc', keyId: 129, channels: [tc(0, 1)] }, { spi: 4, link: 'tc', keyId: 130, channels: [tc(1, 0)] },
    { spi: 17, link: 'tm', keyId: 131, channels: [tm(0)] }, { spi: 18, link: 'tm', keyId: 132, channels: [tm(1)] }, { spi: 19, link: 'tm', keyId: 133, channels: [tm(2)] },
  ];
  return [...first, ...first.map((p): SaPlan => ({ spi: p.spi + 10, link: p.link, keyId: null, channels: [] }))];
}

function build(side: Side, keys: KeyStore, plan: readonly SaPlan[]): SaTable {
  const table = new SaTable(side, keys);
  for (const p of plan) {
    table.create(p.spi, { link: p.link, window: p.window });
    if (p.keyId === null) continue;
    table.rekey(p.spi, { keyId: p.keyId });
    table.start(p.spi, p.channels);
  }
  table.forgetTransitions();
  return table;
}

/** The first keys and SAs of one side. */
export function provision(side: Side, file: KeyFile, plan: readonly SaPlan[]): SaTable {
  return build(side, KeyStore.fromFile(file), plan);
}

/** The highest TC number of each SPI in what is left of both sides, also for SAs that expired or were deleted. */
export function highestTcNumbers(...known: readonly SaSnapshot[]): Map<number, bigint> {
  const out = new Map<number, bigint>();
  for (const s of known) for (const p of s.peaks) if (BigInt(p.highest) > (out.get(p.spi) ?? -1n)) out.set(p.spi, BigInt(p.highest));
  return out;
}

const liveDigests = (keys: KeyStore): string[] => keys.list().filter((k) => k.state !== 'destroyed').map((k) => keys.fingerprint(k.id));

export interface ResyncOptions {
  /** It gives the master keys and the IDs. */
  readonly file: KeyFile;
  readonly plan: readonly SaPlan[];
  /** The old stores: no new key repeats one of their keys, and all keys that they held or retired stay refused. */
  readonly oldKeys?: readonly KeyStore[];
  readonly random?: RandomSource;
}

/**
 * Gives both sides the first SAs again, each with new random key bytes under the ID of its first key. So all numbers start
 * again at 0, no IV repeats, old frames fail the MAC, and even an SA at the end of its numbers works again.
 */
export function resynchronize(options: ResyncOptions): { ground: SaTable; craft: SaTable } {
  const { file, plan } = options;
  const random = options.random ?? systemRandom;
  const keys = [KeyStore.fromFile(file), KeyStore.fromFile(file)] as const;
  const taken = (b: Uint8Array): boolean => [...keys, ...(options.oldKeys ?? [])].some((k) => k.holderOf(b) !== null || k.isRetired(b));
  const seen = new Set<number>();
  for (const { keyId } of plan) {
    if (keyId === null) continue;
    if (!file.ids.includes(keyId)) throw new SecurityError('UNKNOWN_KEY', `the key file has no key ${keyId}`);
    if (seen.has(keyId)) throw new SecurityError('KEY_IN_USE', `key ${keyId} serves two SAs`);
    seen.add(keyId);
    const bytes = freshKey(random, taken);
    for (const store of keys) store.put(keyId, bytes, { state: 'active' });
    bytes.fill(0);
  }
  // Only master keys go on, so everything else that an old store held is retired.
  const inUse = new Set(liveDigests(keys[0]));
  const retired = [...new Set((options.oldKeys ?? []).flatMap((k) => [...k.retiredDigests(), ...liveDigests(k)]))].filter((d) => !inUse.has(d));
  for (const store of keys) store.restoreRetired(retired, []);
  return { ground: build('ground', keys[0], plan), craft: build('craft', keys[1], plan) };
}
