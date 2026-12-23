// Whole bundles, RFC 9171 sections 4.1 and 5.5.
import { WireError, concat } from './bytes';
import { BlockFlag, BlockType, encodeBlock, readBlock, readBundleAge, readHopCount, readPreviousNode } from './blocks';
import type { Block } from './blocks';
import { CborReader } from './cbor';
import { NULL_EID } from './eid';
import { BundleFlag, encodePrimary, fromDtnTime, readPrimary } from './primary';
import type { Primary } from './primary';

export interface Bundle {
  primary: Primary;
  /** In wire order. The payload block is last. */
  blocks: Block[];
}

const REPORTS = BundleFlag.reportReception | BundleFlag.reportForwarding | BundleFlag.reportDelivery | BundleFlag.reportDeletion;

/**
 * The rules of RFC 9171 that this bundle breaks, in plain words. Empty when there are none.
 * One rule is left to the caller: a primary block without a CRC needs an integrity block that targets it (section 4.3.1).
 * The examples of RFC 9173 do not follow it.
 */
export function checkBundle({ primary: p, blocks }: Bundle): string[] {
  const out: string[] = [];
  const rule = (ok: boolean, text: string) => { if (!ok) out.push(text); };
  const count = (type: number) => blocks.filter((b) => b.type === type).length;
  const last = blocks.at(-1);
  rule(last?.type === BlockType.payload && count(BlockType.payload) === 1, 'there must be one payload block, and it must be last');
  rule(blocks.every((b) => (b.type === BlockType.payload) === (b.number === 1)), 'the payload block, and no other, has block number 1');
  rule(blocks.every((b) => b.number !== 0) && new Set(blocks.map((b) => b.number)).size === blocks.length, 'block numbers must be unique and above zero');
  const anonymous = p.source === NULL_EID; const admin = Boolean(p.flags & BundleFlag.adminRecord);
  rule(!((admin || anonymous) && p.flags & REPORTS), 'an administrative record or a bundle without a source cannot ask for status reports');
  rule(!((admin || anonymous) && blocks.some((b) => b.flags & BlockFlag.reportIfUnprocessed)), 'a block of an administrative record or of a bundle without a source cannot ask for a status report');
  rule(!anonymous || Boolean(p.flags & BundleFlag.mustNotFragment), 'a bundle without a source must have the must-not-fragment flag');
  rule(p.created.time !== 0 || count(BlockType.bundleAge) === 1, 'a bundle with creation time zero needs one bundle age block');
  for (const [name, type] of [['bundle age', BlockType.bundleAge], ['previous node', BlockType.previousNode], ['hop count', BlockType.hopCount]] as const) {
    rule(count(type) <= 1, `there can be only one ${name} block`);
  }
  if (p.fragment && last) rule(p.fragment.offset + last.data.length <= p.fragment.totalLength, 'the fragment goes past the total length');
  // An encryption block can turn the data of another block into ciphertext, so only look inside when there is none.
  if (count(BlockType.confidentiality) === 0) {
    for (const b of blocks) {
      try {
        if (b.type === BlockType.bundleAge) readBundleAge(b);
        if (b.type === BlockType.previousNode) readPreviousNode(b);
        if (b.type === BlockType.hopCount) readHopCount(b);
      } catch (e) { out.push(`block ${b.number}: ${(e as Error).message}`); }
    }
  }
  return out;
}

/** Encode a bundle. Throws a RangeError when `checkBundle` finds a problem. */
export function encodeBundle(b: Bundle): Uint8Array {
  const problems = checkBundle(b);
  if (problems.length) throw new RangeError(problems.join('; '));
  return concat([Uint8Array.of(0x9f), encodePrimary(b.primary), ...b.blocks.map(encodeBlock), Uint8Array.of(0xff)]);
}

/** Decode one bundle. Throws a WireError on malformed bytes, a wrong CRC, or a bundle that `checkBundle` refuses. */
export function decodeBundle(bytes: Uint8Array): Bundle {
  const r = new CborReader(bytes);
  if (r.take(1)[0] !== 0x9f) throw new WireError('a bundle starts with an indefinite-length array');
  let primary: Primary | undefined;
  const blocks: Block[] = [];
  while (r.peek() !== 0xff) {
    const start = r.pos;
    const v = r.read(); const raw = r.bytes.subarray(start, r.pos);
    if (primary) blocks.push(readBlock(v, raw)); else primary = readPrimary(v, raw);
  }
  r.pos++;
  if (!r.atEnd) throw new WireError('extra bytes after the bundle');
  if (!primary) throw new WireError('the bundle has no primary block');
  const problems = checkBundle({ primary, blocks });
  if (problems.length) throw new WireError(problems.join('; '));
  return { primary, blocks };
}

/** The payload of a bundle that `checkBundle` accepts. */
export function payloadOf(b: Bundle): Uint8Array {
  const last = b.blocks.at(-1);
  if (last?.type !== BlockType.payload) throw new RangeError('the bundle has no payload block');
  return last.data;
}

/**
 * True when the age of the bundle is above its lifetime, RFC 9171 section 5.5.
 * `now` is Unix time in milliseconds, or null at a node without an accurate clock.
 * The age comes from the creation time when both clocks are good. Otherwise it is the bundle age block plus `heldMs`,
 * the time since this node received the bundle.
 */
export function expired(b: Bundle, now: number | null, heldMs = 0): boolean {
  const { created, lifetime } = b.primary;
  if (now !== null && created.time !== 0) return now - fromDtnTime(created.time) > Number(lifetime);
  const age = b.blocks.find((x) => x.type === BlockType.bundleAge);
  if (!age) throw new RangeError('the age is unknown: no clock time and no bundle age block');
  return readBundleAge(age) + heldMs > Number(lifetime);
}
