// Endpoint ids, RFC 9171 section 4.2.5.1. They are kept as URI text: "ipn:2.1", "dtn://node/service" or "dtn:none".
import { U64_MAX, WireError, toUint } from './bytes';
import { asArray, asUint } from './cbor';
import type { Cbor } from './cbor';

export type Eid = string;
export const NULL_EID: Eid = 'dtn:none';

const IPN = /^ipn:(0|[1-9]\d{0,19})\.(0|[1-9]\d{0,19})$/;
const DTN_SSP = /^\/\/[A-Za-z0-9\-._~!$&'()*+,;=%]*\/[\x21-\x7e]*$/;

/** The CBOR form of an endpoint id. Throws a RangeError when the text is not a valid ipn or dtn id. */
export function eidToCbor(eid: Eid): Cbor {
  if (eid === NULL_EID) return [1, 0];
  const ipn = IPN.exec(eid);
  if (ipn) {
    const n = [BigInt(ipn[1]), BigInt(ipn[2])];
    if (n.every((v) => v <= U64_MAX)) return [2, n.map(toUint)];
  }
  if (eid.startsWith('dtn:') && DTN_SSP.test(eid.slice(4))) return [1, eid.slice(4)];
  throw new RangeError(`not an ipn or dtn endpoint id: ${eid}`);
}

export function eidFromCbor(v: Cbor | undefined, what = 'endpoint id'): Eid {
  const [scheme, ssp] = asArray(v, what, 2);
  if (scheme === 2) {
    const [node, service] = asArray(ssp, `${what} ipn part`, 2);
    return `ipn:${asUint(node, `${what} node number`)}.${asUint(service, `${what} service number`)}`;
  }
  if (scheme !== 1) throw new WireError(`${what}: URI scheme is not dtn or ipn`);
  if (ssp === 0) return NULL_EID;
  if (typeof ssp !== 'string' || !DTN_SSP.test(ssp)) throw new WireError(`${what} is not a valid dtn id`);
  return `dtn:${ssp}`;
}
