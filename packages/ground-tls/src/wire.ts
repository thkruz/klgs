// The few byte tools and names that TLS 1.3 needs, RFC 8446.

/** Alert descriptions, section 6. */
export const ALERT = {
  close_notify: 0, unexpected_message: 10, bad_record_mac: 20, record_overflow: 22, handshake_failure: 40, bad_certificate: 42, unsupported_certificate: 43,
  illegal_parameter: 47, decode_error: 50, decrypt_error: 51, protocol_version: 70, user_canceled: 90, missing_extension: 109, unsupported_extension: 110,
  certificate_required: 116,
} as const;
export type AlertName = keyof typeof ALERT;
export const alertName = (code: number): string => Object.entries(ALERT).find(([, v]) => v === code)?.[0] ?? `alert ${code}`;

/** Ends the session: `alert` goes to the other side, the message stays here. */
export class TlsProblem extends Error {
  readonly alert: AlertName;
  constructor(alert: AlertName, message: string) { super(message); this.alert = alert; }
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
export const uint = (v: number, size: number): Uint8Array => Uint8Array.from({ length: size }, (_, i) => Math.floor(v / 2 ** (8 * (size - 1 - i))) & 255);
/** Bytes with their length in front. */
export const block = (size: number, ...parts: Uint8Array[]): Uint8Array => { const body = concat(...parts); return concat(uint(body.length, size), body); };
export const extension = (type: number, ...body: Uint8Array[]): Uint8Array => concat(uint(type, 2), block(2, ...body));
export const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** Reads a message. Every step past its end is a `decode_error`. */
export class Reader {
  private at = 0;
  constructor(private readonly bytes: Uint8Array) {}
  get left(): number { return this.bytes.length - this.at; }
  take(n: number): Uint8Array {
    if (n > this.left) throw new TlsProblem('decode_error', 'a message is too short');
    return this.bytes.slice(this.at, this.at += n);
  }
  uint(size: number): number { return this.take(size).reduce((v, b) => v * 256 + b, 0); }
  block(size: number): Uint8Array { return this.take(this.uint(size)); }
  end(): void { if (this.left) throw new TlsProblem('decode_error', 'a message is too long'); }
}

export function readExtensions(bytes: Uint8Array): Map<number, Uint8Array> {
  const r = new Reader(bytes), out = new Map<number, Uint8Array>();
  while (r.left) {
    const type = r.uint(2);
    if (out.has(type)) throw new TlsProblem('illegal_parameter', `extension ${type} comes twice`);
    out.set(type, r.block(2));
  }
  return out;
}
/** A list of 2-byte numbers with its length in front. */
export function readList(bytes: Uint8Array, lengthSize: number): number[] {
  const outer = new Reader(bytes), r = new Reader(outer.block(lengthSize)), out: number[] = [];
  outer.end();
  while (r.left) out.push(r.uint(2));
  return out;
}
