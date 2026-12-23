/** Number of ones in a 32-bit word. */
export function popcount(value: number): number {
  let v = value - ((value >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

/** The octet that starts at a bit offset, most significant bit first. The caller keeps the offset in range. */
export function octetAt(bytes: Uint8Array, bit: number): number {
  const i = bit >>> 3;
  const shift = bit & 7;
  return shift === 0 ? bytes[i] : ((bytes[i] << shift) | (bytes[i + 1] >>> (8 - shift))) & 0xff;
}
