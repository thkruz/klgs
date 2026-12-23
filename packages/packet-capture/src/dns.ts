import { ipv4Bytes } from './addresses';
import { checkUint, concat, view } from './bytes';

export interface DnsQuestion { /** Matches the answer to the question. */ id: number; name: string }

/** A host name as length-prefixed labels (RFC 1035 section 3.1). */
function encodeName(name: string): Uint8Array {
  const labels = name.replace(/\.$/, '').split('.');
  if (!labels.every((l) => /^[a-z0-9_-]{1,63}$/i.test(l)) || name.length > 253) throw new RangeError(`not a host name: ${name}`);
  return concat([...labels.map((l) => Uint8Array.of(l.length, ...new TextEncoder().encode(l))), Uint8Array.of(0)]);
}

function message(q: DnsQuestion, flags: number, answers: Uint8Array[]): Uint8Array {
  const header = new Uint8Array(12);
  const v = view(header);
  v.setUint16(0, checkUint(q.id, 16, 'DNS id'));
  v.setUint16(2, flags);
  v.setUint16(4, 1);
  v.setUint16(6, answers.length);
  return concat([header, encodeName(q.name), Uint8Array.of(0, 1, 0, 1), ...answers]);
}

/** The UDP payload of a question for the A record of a name, with recursion desired. */
export const dnsQuery = (q: DnsQuestion): Uint8Array => message(q, 0x0100, []);

/** The UDP payload of the answer with one A record. Default time to live 300 s. */
export function dnsResponse(q: DnsQuestion & { address: string; ttlS?: number }): Uint8Array {
  const record = new Uint8Array(16);
  const v = view(record);
  v.setUint16(0, 0xc00c); // Points to the name in the question.
  v.setUint16(2, 1);
  v.setUint16(4, 1);
  v.setUint32(6, checkUint(q.ttlS ?? 300, 31, 'time to live'));
  v.setUint16(10, 4);
  record.set(ipv4Bytes(q.address), 12);
  return message(q, 0x8180, [record]);
}
