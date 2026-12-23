// The abstract security block, RFC 9172 section 3.6. Its fields follow each other without an array around them.
import { WireError, concat } from './bytes';
import { CborReader, asArray, asNumber, encodeCbor } from './cbor';
import type { Cbor } from './cbor';
import { eidFromCbor, eidToCbor } from './eid';
import type { Eid } from './eid';

/** An id and its value: one security context parameter or one security result. */
export type IdValue = readonly [id: number, value: Cbor];

export interface SecurityBlock {
  /** Block numbers. Zero is the primary block. */
  targets: number[];
  contextId: number;
  source: Eid;
  /** Leave out when there are none. */
  parameters?: IdValue[];
  /** One list for each target, in the same order. */
  results: IdValue[][];
}

export function encodeSecurityBlock(s: SecurityBlock): Uint8Array {
  if (!s.targets.length || new Set(s.targets).size !== s.targets.length) throw new RangeError('security targets must be present and unique');
  if (s.results.length !== s.targets.length) throw new RangeError('each security target needs one list of results');
  const fields: Cbor[] = [s.targets, s.contextId, s.parameters?.length ? 1 : 0, eidToCbor(s.source)];
  if (s.parameters?.length) fields.push(s.parameters);
  return concat([...fields, s.results].map(encodeCbor));
}

const idValues = (v: Cbor, what: string): IdValue[] => asArray(v, what).map((x) => {
  const [id, value] = asArray(x, what, 2);
  return [asNumber(id, `${what} id`), value];
});

export function decodeSecurityBlock(data: Uint8Array): SecurityBlock {
  const r = new CborReader(data);
  const targets = asArray(r.read(), 'security targets').map((t) => asNumber(t, 'security target'));
  if (!targets.length || new Set(targets).size !== targets.length) throw new WireError('security targets must be present and unique');
  // The IANA registry allows negative context ids for private use.
  const contextId = r.read();
  if (typeof contextId !== 'number') throw new WireError('security context id is not an integer');
  const flags = asNumber(r.read(), 'security context flags');
  const source = eidFromCbor(r.read(), 'security source');
  const parameters = flags & 1 ? idValues(r.read(), 'security parameter') : undefined;
  const results = asArray(r.read(), 'security results').map((x) => idValues(x, 'security result'));
  if (results.length !== targets.length) throw new WireError('each security target needs one list of results');
  if (!r.atEnd) throw new WireError('extra bytes after the security block');
  return { targets, contextId, source, ...(parameters && { parameters }), results };
}
