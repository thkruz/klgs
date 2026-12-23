// CRC types of RFC 9171 section 4.2.1. Both are reflected, start with all ones and are inverted at the end.

export type CrcType = 0 | 1 | 2;

function table(poly: number): Uint32Array {
  return Uint32Array.from({ length: 256 }, (_, i) => {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ poly : c >>> 1;
    return c >>> 0;
  });
}
const X25 = table(0x8408);
const CASTAGNOLI = table(0x82f63b78);

const run = (t: Uint32Array, c: number, bytes: Uint8Array) => {
  for (const b of bytes) c = (c >>> 8) ^ t[(c ^ b) & 0xff];
  return c;
};

/** X.25 CRC-16. */
export function crc16(bytes: Uint8Array): number { return run(X25, 0xffff, bytes) ^ 0xffff; }

/** CRC-32C (Castagnoli). */
export function crc32c(bytes: Uint8Array): number { return (run(CASTAGNOLI, 0xffffffff, bytes) ^ 0xffffffff) >>> 0; }

export const crcSize = (type: CrcType): number => [0, 2, 4][type];

/** Fill in the CRC at the end of an encoded block. The last bytes of `block` must be the zeroed CRC value. */
export function sealCrc(block: Uint8Array, type: CrcType): Uint8Array {
  const v = new DataView(block.buffer, block.byteOffset, block.byteLength);
  if (type === 1) v.setUint16(block.length - 2, crc16(block));
  if (type === 2) v.setUint32(block.length - 4, crc32c(block));
  return block;
}

/** True when the CRC value at the end of an encoded block is right. */
export function crcMatches(block: Uint8Array, type: CrcType): boolean {
  const copy = new Uint8Array(block);
  copy.fill(0, copy.length - crcSize(type));
  return sealCrc(copy, type).every((b, i) => b === block[i]);
}
