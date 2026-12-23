// Frame error control field, 132.0-B-3 section 4.1.6 and 232.0-B-4 section 4.1.4:
// G(X) = X^16 + X^12 + X^5 + 1, register preset to all ones, first bit sent is the MSB, no final inversion.
const TABLE = Uint16Array.from({ length: 256 }, (_, n) => {
  let r = n << 8;
  for (let i = 0; i < 8; i++) r = r & 0x8000 ? (r << 1) ^ 0x1021 : r << 1;
  return r & 0xffff;
});

export function crc16(data: Uint8Array): number {
  let r = 0xffff;
  for (const b of data) r = ((r << 8) ^ TABLE[(r >> 8) ^ b]!) & 0xffff;
  return r;
}

export function appendCrc16(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length + 2);
  out.set(data);
  const c = crc16(data);
  out[data.length] = c >> 8;
  out[data.length + 1] = c & 0xff;
  return out;
}

/** True when the last two octets are the check of the ones before them (the syndrome is zero). */
export function checkCrc16(frame: Uint8Array): boolean {
  return frame.length >= 2 && crc16(frame) === 0;
}
