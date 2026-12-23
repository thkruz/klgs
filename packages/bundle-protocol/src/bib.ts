// Block Integrity Blocks with BIB-HMAC-SHA2: RFC 9172 section 3.7 and RFC 9173 section 3.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { WireError, concat } from './bytes';
import { BlockFlag, BlockType } from './blocks';
import type { Block } from './blocks';
import { decodeSecurityBlock, encodeSecurityBlock } from './bpsec';
import type { SecurityBlock } from './bpsec';
import type { Bundle } from './bundle';
import { encodeCbor } from './cbor';
import type { Eid } from './eid';
import { encodePrimary } from './primary';

export const BIB_HMAC_SHA2 = 1;
/** SHA variants: HMAC 256/256, 384/384 and 512/512. */
export type ShaVariant = 5 | 6 | 7;
const HASH = { 5: 'sha256', 6: 'sha384', 7: 'sha512' } as const;
/** What the HMAC covers besides the target, RFC 9173 section 3.3.3. */
export const ScopeFlag = { primaryBlock: 1, targetHeader: 2, securityHeader: 4 } as const;
const ALL_SCOPE = 7;
const PARAM = { variant: 1, wrappedKey: 2, scope: 3 } as const;
const RESULT_HMAC = 1;
const KNOWN_BLOCK_FLAGS = BlockFlag.replicate | BlockFlag.reportIfUnprocessed | BlockFlag.deleteBundleIfUnprocessed | BlockFlag.discardIfUnprocessed;

export interface TargetForm {
  /**
   * Put a byte string head in front of the primary block when it is the target.
   * RFC 9173 section 3.7 does not have this head, but the example in its Appendix A.3 was computed with it
   * (erratum 9192, reported and not yet verified). Leave it off unless a peer needs it.
   */
  wrapPrimaryTarget?: boolean;
}

const header = (b: Pick<Block, 'type' | 'number' | 'flags'>) => concat([b.type, b.number, b.flags & KNOWN_BLOCK_FLAGS].map(encodeCbor));

/** The integrity-protected plaintext of one target, RFC 9173 section 3.7. */
export function integrityInput(bundle: Bundle, target: number, scopeFlags: number, bib: Pick<Block, 'type' | 'number' | 'flags'>, form: TargetForm = {}): Uint8Array {
  const scope = scopeFlags & ALL_SCOPE;
  const parts = [encodeCbor(scope)];
  const block = target === 0 ? undefined : bundle.blocks.find((b) => b.number === target);
  if (target !== 0 && !block) throw new RangeError(`the bundle has no block ${target}`);
  if (block && scope & ScopeFlag.primaryBlock) parts.push(encodePrimary(bundle.primary));
  if (block && scope & ScopeFlag.targetHeader) parts.push(header(block));
  if (scope & ScopeFlag.securityHeader) parts.push(header(bib));
  if (block) parts.push(encodeCbor(block.data));
  else {
    // The CRC of a target is removed before the HMAC is computed (section 3.8.1).
    const primary = encodePrimary({ ...bundle.primary, crcType: 0 });
    parts.push(form.wrapPrimaryTarget ? encodeCbor(primary) : primary);
  }
  return concat(parts);
}

const hmac = (variant: ShaVariant, key: Uint8Array, input: Uint8Array) => new Uint8Array(createHmac(HASH[variant], key).update(input).digest());

function securityBlocks(bundle: Bundle, type: number): { block: Block; asb: SecurityBlock }[] {
  return bundle.blocks.filter((b) => b.type === type).map((block) => ({ block, asb: decodeSecurityBlock(block.data) }));
}

export interface BibOptions extends TargetForm {
  /** Block numbers to protect. Zero is the primary block. */
  targets: number[];
  /** RFC 9173 wants a key as long as the HMAC output. Other lengths work, because the examples in its Appendix A use a short key. */
  key: Uint8Array;
  source: Eid;
  /** Default 6, HMAC 384/384. */
  shaVariant?: ShaVariant;
  /** Default 7, all of them. */
  scopeFlags?: number;
  /** Default: the lowest free number from 2. */
  blockNumber?: number;
  blockFlags?: number;
}

/** A new bundle with an integrity block right after the primary block. The CRC of each target is removed, as RFC 9173 section 3.8.1 says. */
export function addBib(bundle: Bundle, o: BibOptions): Bundle {
  const variant = o.shaVariant ?? 6; const scope = o.scopeFlags ?? ALL_SCOPE;
  if (!(variant in HASH)) throw new RangeError(`unknown SHA variant ${variant}`);
  if (!Number.isInteger(scope) || scope < 0 || scope > ALL_SCOPE) throw new RangeError('integrity scope flags are not from 0 to 7');
  if (!o.key.length) throw new RangeError('the key is empty');
  const used = new Set([0, 1, ...bundle.blocks.map((b) => b.number)]);
  let number = o.blockNumber ?? 2;
  if (o.blockNumber === undefined) while (used.has(number)) number++;
  if (used.has(number)) throw new RangeError(`block number ${number} is taken`);
  // An encrypted integrity block cannot be read, so its targets are not known here.
  const locked = securityBlocks(bundle, BlockType.confidentiality).flatMap((s) => s.asb.targets);
  const readable = bundle.blocks.filter((b) => b.type === BlockType.integrity && !locked.includes(b.number)).map((b) => decodeSecurityBlock(b.data));
  const signed = readable.flatMap((s) => s.targets);
  for (const t of o.targets) {
    const type = bundle.blocks.find((b) => b.number === t)?.type;
    if (t !== 0 && type === undefined) throw new RangeError(`the bundle has no block ${t}`);
    if (type === BlockType.integrity || type === BlockType.confidentiality) throw new RangeError(`block ${t} is a security block and cannot be a target`);
    if (locked.includes(t) || signed.includes(t)) throw new RangeError(`block ${t} already has a security block`);
  }
  // Signing the primary block removes its CRC, which changes the input of every earlier HMAC that covers the primary block.
  const coversPrimary = (s: SecurityBlock) => s.contextId === BIB_HMAC_SHA2 && (Number(new Map(s.parameters).get(PARAM.scope) ?? ALL_SCOPE) & ScopeFlag.primaryBlock) !== 0;
  if (o.targets.includes(0) && bundle.primary.crcType !== 0 && readable.some(coversPrimary)) {
    throw new RangeError('an earlier integrity block covers the primary block with its CRC: sign the primary block first, or in the same integrity block');
  }
  const strip = <T extends Bundle['primary'] | Block>(x: T, n: number): T => (o.targets.includes(n) ? { ...x, crcType: 0 } : x);
  const clean: Bundle = { primary: strip(bundle.primary, 0), blocks: bundle.blocks.map((b) => strip(b, b.number)) };
  const head = { type: BlockType.integrity, number, flags: o.blockFlags ?? 0 };
  const data = encodeSecurityBlock({
    targets: o.targets, contextId: BIB_HMAC_SHA2, source: o.source, parameters: [[PARAM.variant, variant], [PARAM.scope, scope]],
    results: o.targets.map((t) => [[RESULT_HMAC, hmac(variant, o.key, integrityInput(clean, t, scope, head, o))]]),
  });
  return { primary: clean.primary, blocks: [{ ...head, crcType: 0, data }, ...clean.blocks] };
}

export type BibFailure =
  | 'no-such-bib' | 'malformed' | 'unsupported-context' | 'unsupported-variant' | 'wrapped-key-unsupported' | 'encrypted'
  | 'missing-target' | 'invalid-target' | 'missing-result' | 'hmac-mismatch';
export type TargetCheck = { target: number; ok: true } | { target: number; ok: false; reason: BibFailure };
/** `reason` is the first failure. `targets` is empty when the block itself could not be used. */
export type BibCheck = { ok: true; targets: TargetCheck[] } | { ok: false; reason: BibFailure; targets: TargetCheck[] };

/** Check integrity block `bibNumber`. A bad bundle gives a result with a reason, never an exception. */
export function verifyBib(bundle: Bundle, bibNumber: number, key: Uint8Array, form: TargetForm = {}): BibCheck {
  const fail = (reason: BibFailure): BibCheck => ({ ok: false, reason, targets: [] });
  const bib = bundle.blocks.find((b) => b.number === bibNumber && b.type === BlockType.integrity);
  if (!bib) return fail('no-such-bib');
  try {
    const encrypted = securityBlocks(bundle, BlockType.confidentiality).flatMap((s) => s.asb.targets);
    if (encrypted.includes(bibNumber)) return fail('encrypted');
    const asb = decodeSecurityBlock(bib.data);
    if (asb.contextId !== BIB_HMAC_SHA2) return fail('unsupported-context');
    const parameters = new Map(asb.parameters);
    if (parameters.size !== (asb.parameters?.length ?? 0)) return fail('malformed');
    if (parameters.has(PARAM.wrappedKey)) return fail('wrapped-key-unsupported');
    const variant = parameters.get(PARAM.variant) ?? 6; const scope = parameters.get(PARAM.scope) ?? ALL_SCOPE;
    if (variant !== 5 && variant !== 6 && variant !== 7) return fail('unsupported-variant');
    if (typeof scope !== 'number' || scope < 0 || scope > 0xffff) return fail('malformed');
    const targets = asb.targets.map((target, i): TargetCheck => {
      const no = (reason: BibFailure): TargetCheck => ({ target, ok: false, reason });
      const type = bundle.blocks.find((b) => b.number === target)?.type;
      if (target !== 0 && type === undefined) return no('missing-target');
      if (type === BlockType.integrity || type === BlockType.confidentiality) return no('invalid-target');
      if (encrypted.includes(target)) return no('encrypted');
      const found = asb.results[i].filter(([id]) => id === RESULT_HMAC);
      const expected = found[0]?.[1];
      if (found.length !== 1 || !(expected instanceof Uint8Array)) return no('missing-result');
      const actual = hmac(variant, key, integrityInput(bundle, target, scope, bib, form));
      return expected.length === actual.length && timingSafeEqual(expected, actual) ? { target, ok: true } : no('hmac-mismatch');
    });
    const bad = targets.find((t) => !t.ok);
    return bad && !bad.ok ? { ok: false, reason: bad.reason, targets } : { ok: true, targets };
  } catch (e) {
    if (e instanceof WireError || e instanceof RangeError) return fail('malformed');
    throw e;
  }
}
