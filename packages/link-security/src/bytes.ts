import { SecurityError } from './errors';

export function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** Big-endian unsigned integer, right-justified in `size` octets. */
export function uint(value: number | bigint, size: number, what = 'value'): Uint8Array {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new RangeError(`${what}: ${value} is not a whole number`);
  let v = BigInt(value);
  if (v < 0n || v >= 1n << BigInt(size * 8)) throw new RangeError(`${what}: ${value} does not fit in ${size} octets`);
  const out = new Uint8Array(size);
  for (let i = size - 1; i >= 0; i--) { out[i] = Number(v & 0xffn); v >>= 8n; }
  return out;
}

export function readUint(b: Uint8Array): bigint {
  let v = 0n;
  for (const x of b) v = (v << 8n) | BigInt(x);
  return v;
}

/** Reads fields in order. Running past the end, or stopping short of it, is malformed input. */
export class Reader {
  #at = 0;
  constructor(private readonly bytes: Uint8Array, private readonly what: string) {}
  get left(): number { return this.bytes.length - this.#at; }
  take(n: number): Uint8Array {
    if (n > this.left) throw new SecurityError('MALFORMED', `${this.what}: too short`);
    return this.bytes.slice(this.#at, this.#at += n);
  }
  num(n: 1 | 2 | 4): number { return Number(readUint(this.take(n))); }
  end(): void {
    if (this.left) throw new SecurityError('MALFORMED', `${this.what}: ${this.left} octets too many`);
  }
}
