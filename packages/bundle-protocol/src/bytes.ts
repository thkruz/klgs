/** Input bytes that break the wire format. Wrong arguments from the caller are a RangeError instead. */
export class WireError extends Error {
  override name = 'WireError';
}

/** An unsigned integer up to 2^64 - 1. Decoders return a number when it is exact and a bigint when it is not. */
export type Uint = number | bigint;

export const U64_MAX = 0xffffffffffffffffn;

export function toUint(v: bigint): Uint {
  return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
}

/** The value as a bigint, after a check that it is a whole number from 0 to `max`. */
export function checkUint(v: Uint, what: string, max = U64_MAX): bigint {
  if (typeof v === 'number' && !Number.isSafeInteger(v)) throw new RangeError(`${what}: ${v} is not an exact whole number`);
  const b = BigInt(v);
  if (b < 0n || b > max) throw new RangeError(`${what}: ${v} is not from 0 to ${max}`);
  return b;
}

export function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** A plain Uint8Array over the same memory. The slice() of a Node Buffer shares memory; the slice() of this one copies. */
export function plain(b: Uint8Array): Uint8Array {
  return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
}

/** Big-endian unsigned integer in `size` bytes. */
export function uintBytes(v: Uint, size: 1 | 2 | 4 | 8, what: string): Uint8Array {
  let b = checkUint(v, what, (1n << BigInt(size * 8)) - 1n);
  const out = new Uint8Array(size);
  for (let i = size - 1; i >= 0; i--) { out[i] = Number(b & 0xffn); b >>= 8n; }
  return out;
}

export function readUint(b: Uint8Array): Uint {
  let v = 0n;
  for (const x of b) v = (v << 8n) | BigInt(x);
  return toUint(v);
}

export function utf8(b: Uint8Array): string {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b); } catch { throw new WireError('text is not valid UTF-8'); }
}
