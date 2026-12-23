export function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** A copy. Node's Buffer.slice() shares memory, so decoded fields must not use it. */
export function copy(b: Uint8Array, from = 0, to = b.length): Uint8Array {
  return new Uint8Array(b.subarray(from, to));
}
