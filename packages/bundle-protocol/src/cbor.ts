// The part of CBOR (RFC 8949) that BPv7 and BPSec need: integers, byte strings, text strings and arrays,
// in the deterministic encoding of RFC 8949 section 4.2.1. The bundle module writes the one indefinite-length array itself.
import { U64_MAX, WireError, checkUint, concat, plain, toUint, uintBytes, utf8 } from './bytes';
import type { Uint } from './bytes';

export type Cbor = Uint | string | Uint8Array | readonly Cbor[];

const MAX_DEPTH = 16;

function head(major: number, v: bigint): Uint8Array {
  const m = major << 5;
  if (v < 24n) return Uint8Array.of(m | Number(v));
  const [info, size] = v <= 0xffn ? [24, 1] as const : v <= 0xffffn ? [25, 2] as const : v <= 0xffffffffn ? [26, 4] as const : [27, 8] as const;
  return concat([Uint8Array.of(m | info), uintBytes(v, size, 'CBOR value')]);
}

export function encodeCbor(v: Cbor): Uint8Array {
  if (typeof v === 'number' || typeof v === 'bigint') {
    if (v < 0) return head(1, checkUint(typeof v === 'number' ? -1 - v : -1n - v, 'CBOR negative integer'));
    return head(0, checkUint(v, 'CBOR integer'));
  }
  if (typeof v === 'string') {
    const b = new TextEncoder().encode(v);
    return concat([head(3, BigInt(b.length)), b]);
  }
  if (v instanceof Uint8Array) return concat([head(2, BigInt(v.length)), v]);
  return concat([head(4, BigInt(v.length)), ...v.map(encodeCbor)]);
}

/** Reads CBOR items one after another. Refuses anything that is not in the shortest, definite-length form. */
export class CborReader {
  pos = 0;
  readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array) { this.bytes = plain(bytes); }

  get atEnd(): boolean { return this.pos >= this.bytes.length; }

  peek(): number {
    if (this.atEnd) throw new WireError('CBOR ends too early');
    return this.bytes[this.pos];
  }

  /** The next `n` bytes, copied. */
  take(n: number): Uint8Array {
    if (n > this.bytes.length - this.pos) throw new WireError('CBOR ends too early');
    return this.bytes.slice(this.pos, this.pos += n);
  }

  read(depth = 0): Cbor {
    const first = this.take(1)[0];
    const major = first >> 5; const info = first & 31;
    if (major > 4) throw new WireError(`CBOR major type ${major} is not used here`);
    if (info > 27) throw new WireError(info === 31 ? 'indefinite-length CBOR item' : 'reserved CBOR length');
    let v = BigInt(info);
    if (info > 23) {
      v = 0n;
      for (const b of this.take(1 << (info - 24))) v = (v << 8n) | BigInt(b);
      if (v < [24n, 0x100n, 0x10000n, 0x100000000n][info - 24]) throw new WireError('CBOR integer or length is not in its shortest form');
    }
    if (major === 0) return toUint(v);
    if (major === 1) { const n = -1n - v; return n >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(n) : n; }
    if (v > BigInt(this.bytes.length - this.pos)) throw new WireError('CBOR ends too early');
    const n = Number(v);
    if (major === 2) return this.take(n);
    if (major === 3) return utf8(this.take(n));
    if (depth >= MAX_DEPTH) throw new WireError('CBOR arrays are nested too deeply');
    const out: Cbor[] = [];
    for (let i = 0; i < n; i++) out.push(this.read(depth + 1));
    return out;
  }
}

/** Decode bytes that hold exactly one item. */
export function decodeCbor(bytes: Uint8Array): Cbor {
  const r = new CborReader(bytes);
  const v = r.read();
  if (!r.atEnd) throw new WireError('extra bytes after the CBOR item');
  return v;
}

export function asUint(v: Cbor | undefined, what: string): Uint {
  if ((typeof v !== 'number' && typeof v !== 'bigint') || v < 0 || v > U64_MAX) throw new WireError(`${what} is not an unsigned integer`);
  return v;
}

/** An unsigned integer that a number holds exactly, for fields where a larger value has no use. */
export function asNumber(v: Cbor | undefined, what: string): number {
  const n = asUint(v, what);
  if (typeof n === 'bigint') throw new WireError(`${what} is above 2^53 - 1`);
  return n;
}

export function asBytes(v: Cbor | undefined, what: string): Uint8Array {
  if (!(v instanceof Uint8Array)) throw new WireError(`${what} is not a byte string`);
  return v;
}

export function asArray(v: Cbor | undefined, what: string, length?: number): readonly Cbor[] {
  if (typeof v !== 'object' || v instanceof Uint8Array) throw new WireError(`${what} is not an array`);
  if (length !== undefined && v.length !== length) throw new WireError(`${what} has ${v.length} items, not ${length}`);
  return v;
}
