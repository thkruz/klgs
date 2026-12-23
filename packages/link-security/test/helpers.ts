import { KeyStore, SaTable, provision, trainingKeyFile, type SaPlan, type Side } from '../src';

export const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
/** Spaces are ignored. */
export const unhex = (s: string): Uint8Array => new Uint8Array(Buffer.from(s.replace(/\s/g, ''), 'hex'));

/** A repeatable byte source (xorshift32). For tests only. */
export function seeded(seed: number): (size: number) => Uint8Array {
  let x = (seed * 0x9e3779b1) | 1;
  return (size) => Uint8Array.from({ length: size }, () => {
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    return (x >>> 8) & 0xff;
  });
}

const SCID = 0x0a1;
export const tc = (vcid: number, mapId: number) => ({ link: 'tc', scid: SCID, vcid, mapId }) as const;
export const tm = (vcid: number) => ({ link: 'tm', scid: SCID, vcid }) as const;
/** A mission like KLSAT-1: three SAs up, three down, three unkeyed standbys. */
export const PLAN: readonly SaPlan[] = [
  { spi: 1, link: 'tc', keyId: 128, channels: [tc(0, 0)] }, { spi: 2, link: 'tc', keyId: 129, channels: [tc(0, 1)] }, { spi: 4, link: 'tc', keyId: 130, channels: [tc(1, 0)] },
  { spi: 17, link: 'tm', keyId: 131, channels: [tm(0)] }, { spi: 18, link: 'tm', keyId: 132, channels: [tm(1)] }, { spi: 19, link: 'tm', keyId: 133, channels: [tm(2)] },
  { spi: 11, link: 'tc', keyId: null, channels: [] }, { spi: 12, link: 'tc', keyId: null, channels: [] }, { spi: 14, link: 'tc', keyId: null, channels: [] },
];
export const mission = (side: Side): SaTable => provision(side, trainingKeyFile(), PLAN);

/** Frame headers of spacecraft 0x0A1, laid out by hand. TC: Type-AD, length 0, number 0. TM: OCF flag set. */
export const tcHeader = (vcid: number): Uint8Array => Uint8Array.of(0x00, 0xa1, vcid << 2, 0x00, 0x00);
export const tmHeader = (vcid: number): Uint8Array => Uint8Array.of(0x0a, 0x11 | (vcid << 1), 0x00, 0x00, 0x18, 0x00);

/** SA 9 with a given key, started on one channel. */
export function single(side: Side, link: 'tc' | 'tm', key: Uint8Array, options: { counter?: bigint; window?: number } = {}): SaTable {
  const keys = new KeyStore();
  keys.put(200, key, { state: 'active' });
  const sas = new SaTable(side, keys);
  sas.create(9, { link, window: options.window });
  sas.rekey(9, { keyId: 200, counter: options.counter });
  sas.start(9, [link === 'tc' ? tc(0, 0) : tm(0)]);
  return sas;
}
