import { BlockType, verifyBib } from '@klgs/bundle-protocol';
import type { Bundle, Eid } from '@klgs/bundle-protocol';

/** The node number of an `ipn` id, or undefined for other ids. */
export const nodeOf = (eid: Eid): number | undefined => { const m = /^ipn:(\d+)\.\d+$/.exec(eid); return m ? Number(m[1]) : undefined; };

/** `valid` when the integrity blocks cover the primary block and the payload, and all of them match the key of the source. */
export function integrityOf(b: Bundle, keys: Record<number, Uint8Array>): string {
  const blocks = b.blocks.filter((x) => x.type === BlockType.integrity);
  if (!blocks.length) return 'none';
  const node = nodeOf(b.primary.source), key = node === undefined ? undefined : keys[node];
  if (!key) return 'no key';
  const covered = new Set<number>();
  for (const block of blocks) {
    const result = verifyBib(b, block.number, key);
    if (!result.ok) return result.reason;
    for (const t of result.targets) covered.add(t.target);
  }
  return covered.has(0) && covered.has(1) ? 'valid' : 'incomplete';
}
