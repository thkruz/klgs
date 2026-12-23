// Self-delimiting numeric values, RFC 5326 section 2: seven bits in each byte, and the high bit set on all but the last.
import { U64_MAX, WireError, checkUint, toUint } from './bytes';
import type { Uint } from './bytes';

export function encodeSdnv(v: Uint): Uint8Array {
  let b = checkUint(v, 'SDNV');
  const out = [Number(b & 0x7fn)];
  while ((b >>= 7n) > 0n) out.unshift(Number(b & 0x7fn) | 0x80);
  return Uint8Array.from(out);
}

/** Read the value at `pos`. Values above 2^64 - 1 are refused. */
export function decodeSdnv(bytes: Uint8Array, pos = 0): { value: Uint; next: number } {
  let v = 0n;
  for (let i = pos; i < bytes.length; i++) {
    v = (v << 7n) | BigInt(bytes[i] & 0x7f);
    if (v > U64_MAX) throw new WireError('SDNV is above 2^64 - 1');
    if (bytes[i] < 0x80) return { value: toUint(v), next: i + 1 };
  }
  throw new WireError('SDNV ends too early');
}
