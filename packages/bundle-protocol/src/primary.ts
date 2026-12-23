// The primary block, RFC 9171 section 4.3.1.
import { WireError, checkUint } from './bytes';
import type { Uint } from './bytes';
import { asCrcType, checkCrc, encodeWithCrc } from './blocks';
import { asArray, asNumber, asUint } from './cbor';
import type { Cbor } from './cbor';
import type { CrcType } from './crc';
import { eidFromCbor, eidToCbor } from './eid';
import type { Eid } from './eid';

/** Bundle processing control flags, RFC 9171 section 4.2.3. */
export const BundleFlag = {
  fragment: 0x000001, adminRecord: 0x000002, mustNotFragment: 0x000004, applicationAck: 0x000020, statusTime: 0x000040,
  reportReception: 0x004000, reportForwarding: 0x010000, reportDelivery: 0x020000, reportDeletion: 0x040000,
} as const;

/** Milliseconds from the Unix epoch to the DTN epoch, 2000-01-01T00:00:00Z. */
export const DTN_EPOCH_MS = Date.UTC(2000, 0, 1);
export const toDtnTime = (unixMs: number): number => unixMs - DTN_EPOCH_MS;
export const fromDtnTime = (dtnMs: number): number => dtnMs + DTN_EPOCH_MS;

export interface Primary {
  flags: number;
  crcType: CrcType;
  destination: Eid;
  source: Eid;
  reportTo: Eid;
  /** `time` is DTN time in milliseconds. Zero means that the source has no accurate clock. */
  created: { time: number; sequence: Uint };
  /** Milliseconds after the creation time. */
  lifetime: Uint;
  /** Present if and only if the fragment flag is set. */
  fragment?: { offset: number; totalLength: number };
}

export function encodePrimary(p: Primary): Uint8Array {
  if (Boolean(p.flags & BundleFlag.fragment) !== Boolean(p.fragment)) throw new RangeError('the fragment flag and the fragment fields do not agree');
  const numbers: [string, Uint][] = [['bundle flags', p.flags], ['creation time', p.created.time], ['sequence number', p.created.sequence], ['lifetime', p.lifetime]];
  if (p.fragment) numbers.push(['fragment offset', p.fragment.offset], ['total length', p.fragment.totalLength]);
  for (const [what, v] of numbers) checkUint(v, what);
  const fields: Cbor[] = [7, p.flags, p.crcType, eidToCbor(p.destination), eidToCbor(p.source), eidToCbor(p.reportTo), [p.created.time, p.created.sequence], p.lifetime];
  if (p.fragment) fields.push(p.fragment.offset, p.fragment.totalLength);
  return encodeWithCrc(fields, p.crcType);
}

/** `raw` is the encoded block and `v` the same block after CBOR decoding. */
export function readPrimary(v: Cbor, raw: Uint8Array): Primary {
  const a = asArray(v, 'primary block');
  if (a[0] !== 7) throw new WireError('bundle protocol version is not 7');
  const flags = asNumber(a[1], 'bundle flags');
  const crcType = asCrcType(a[2], 'primary block');
  const isFragment = Boolean(flags & BundleFlag.fragment);
  asArray(a, 'primary block', 8 + (isFragment ? 2 : 0) + (crcType ? 1 : 0));
  const created = asArray(a[6], 'creation timestamp', 2);
  const p: Primary = {
    flags, crcType, destination: eidFromCbor(a[3], 'destination'), source: eidFromCbor(a[4], 'source'), reportTo: eidFromCbor(a[5], 'report-to'),
    created: { time: asNumber(created[0], 'creation time'), sequence: asUint(created[1], 'sequence number') }, lifetime: asUint(a[7], 'lifetime'),
  };
  if (isFragment) p.fragment = { offset: asNumber(a[8], 'fragment offset'), totalLength: asNumber(a[9], 'total length') };
  if (crcType) checkCrc(raw, a[a.length - 1], crcType, 'primary block');
  return p;
}
