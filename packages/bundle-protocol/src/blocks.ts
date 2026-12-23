// The canonical blocks of RFC 9171 sections 4.3.2 and 4.4.
import { WireError, checkUint } from './bytes';
import { asArray, asBytes, asNumber, decodeCbor, encodeCbor } from './cbor';
import type { Cbor } from './cbor';
import { crcMatches, crcSize, sealCrc } from './crc';
import type { CrcType } from './crc';
import { eidFromCbor, eidToCbor } from './eid';
import type { Eid } from './eid';

export const BlockType = { payload: 1, previousNode: 6, bundleAge: 7, hopCount: 10, integrity: 11, confidentiality: 12 } as const;

/** Block processing control flags, RFC 9171 section 4.2.4. */
export const BlockFlag = { replicate: 0x01, reportIfUnprocessed: 0x02, deleteBundleIfUnprocessed: 0x04, discardIfUnprocessed: 0x10 } as const;

export interface Block {
  type: number;
  /** Unique in the bundle. The payload block is always 1. */
  number: number;
  flags: number;
  crcType: CrcType;
  /** The content of the block-type-specific data byte string. */
  data: Uint8Array;
}

export function asCrcType(v: Cbor | undefined, what: string): CrcType {
  if (v !== 0 && v !== 1 && v !== 2) throw new WireError(`${what}: unknown CRC type`);
  return v;
}

/** Encode the fields of any block and add its CRC. */
export function encodeWithCrc(fields: readonly Cbor[], crcType: CrcType): Uint8Array {
  if (![0, 1, 2].includes(crcType)) throw new RangeError(`unknown CRC type ${crcType}`);
  return crcType === 0 ? encodeCbor(fields) : sealCrc(encodeCbor([...fields, new Uint8Array(crcSize(crcType))]), crcType);
}

export function checkCrc(raw: Uint8Array, field: Cbor | undefined, type: CrcType, what: string): void {
  if (asBytes(field, `${what} CRC`).length !== crcSize(type)) throw new WireError(`${what}: CRC has the wrong length`);
  if (!crcMatches(raw, type)) throw new WireError(`${what}: CRC does not match`);
}

export function encodeBlock(b: Block): Uint8Array {
  for (const [what, v] of [['block type', b.type], ['block number', b.number], ['block flags', b.flags]] as const) checkUint(v, what);
  return encodeWithCrc([b.type, b.number, b.flags, b.crcType, b.data], b.crcType);
}

/** `raw` is the encoded block and `v` the same block after CBOR decoding. */
export function readBlock(v: Cbor, raw: Uint8Array): Block {
  const a = asArray(v, 'block');
  const crcType = asCrcType(a[3], 'block');
  asArray(a, 'block', crcType === 0 ? 5 : 6);
  const block = { type: asNumber(a[0], 'block type'), number: asNumber(a[1], 'block number'), flags: asNumber(a[2], 'block flags'), crcType, data: asBytes(a[4], 'block data') };
  if (crcType !== 0) checkCrc(raw, a[5], crcType, `block ${block.number}`);
  return block;
}

export type BlockOptions = Partial<Pick<Block, 'flags' | 'crcType'>>;
const make = (type: number, number: number, data: Uint8Array, o: BlockOptions): Block => ({ type, number, flags: o.flags ?? 0, crcType: o.crcType ?? 0, data });

export const payloadBlock = (data: Uint8Array, o: BlockOptions = {}): Block => make(BlockType.payload, 1, data, o);
export const previousNodeBlock = (number: number, node: Eid, o: BlockOptions = {}): Block => make(BlockType.previousNode, number, encodeCbor(eidToCbor(node)), o);
export const bundleAgeBlock = (number: number, ageMs: number, o: BlockOptions = {}): Block => {
  checkUint(ageMs, 'bundle age');
  return make(BlockType.bundleAge, number, encodeCbor(ageMs), o);
};

export interface HopCount { limit: number; count: number }
export function hopCountBlock(number: number, hops: HopCount, o: BlockOptions = {}): Block {
  checkUint(hops.count, 'hop count');
  if (!Number.isInteger(hops.limit) || hops.limit < 1 || hops.limit > 255) throw new RangeError('hop limit is not from 1 to 255');
  return make(BlockType.hopCount, number, encodeCbor([hops.limit, hops.count]), o);
}

export const readPreviousNode = (b: Block): Eid => eidFromCbor(decodeCbor(b.data), 'previous node');
export const readBundleAge = (b: Block): number => asNumber(decodeCbor(b.data), 'bundle age');
export function readHopCount(b: Block): HopCount {
  const a = asArray(decodeCbor(b.data), 'hop count block', 2);
  const hops = { limit: asNumber(a[0], 'hop limit'), count: asNumber(a[1], 'hop count') };
  if (hops.limit < 1 || hops.limit > 255) throw new WireError('hop limit is not from 1 to 255');
  return hops;
}
