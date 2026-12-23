import { LinkCodingError } from './errors';

/** 231.0 section 3.5: single error correction, or triple error detection only. */
export type BchMode = 'sec' | 'ted';
export const BCH_INFORMATION_OCTETS = 7;
export const BCH_CODEWORD_OCTETS = 8;

/** Seven parity bits of the information octets, g(x) = x^7 + x^6 + x^2 + 1 (section 3.3.2). */
function parity(info: Uint8Array): number {
  let register = 0;
  for (let i = 0; i < BCH_INFORMATION_OCTETS; i++) {
    for (let b = 7; b >= 0; b--) {
      const feedback = ((register >> 6) ^ (info[i] >> b)) & 1;
      register = ((register << 1) & 0x7f) ^ (feedback ? 0x45 : 0);
    }
  }
  return register;
}

// Syndrome of a single wrong bit -> its position among the 63 bits.
const SINGLE = new Map<number, number>();
for (let bit = 0; bit < 56; bit++) {
  const info = new Uint8Array(BCH_INFORMATION_OCTETS);
  info[bit >> 3] = 0x80 >> (bit & 7);
  SINGLE.set(parity(info), bit);
}
for (let bit = 0; bit < 7; bit++) SINGLE.set(0x40 >> bit, 56 + bit);

/** Seven information octets to an eight-octet codeword: complemented parity, then a zero filler bit (section 3.2). */
export function bchEncode(info: Uint8Array): Uint8Array {
  if (info.length !== BCH_INFORMATION_OCTETS) throw new LinkCodingError('length', 'a codeword takes 7 information octets');
  const out = new Uint8Array(BCH_CODEWORD_OCTETS);
  out.set(info);
  out[7] = (~parity(info) & 0x7f) << 1;
  return out;
}

export interface BchDecoded {
  ok: boolean;
  /** The information octets; empty when rejected. */
  data: Uint8Array;
  correctedBits: number;
}

/** The filler bit is not part of the code and is ignored. */
export function bchDecode(codeword: Uint8Array, mode: BchMode = 'sec'): BchDecoded {
  if (codeword.length !== BCH_CODEWORD_OCTETS) throw new LinkCodingError('length', 'a codeword is 8 octets');
  const data = codeword.slice(0, BCH_INFORMATION_OCTETS);
  const syndrome = parity(data) ^ (~(codeword[7] >> 1) & 0x7f);
  if (syndrome === 0) return { ok: true, data, correctedBits: 0 };
  const bit = mode === 'sec' ? SINGLE.get(syndrome) : undefined;
  if (bit === undefined) return { ok: false, data: new Uint8Array(0), correctedBits: 0 };
  if (bit < 56) data[bit >> 3] ^= 0x80 >> (bit & 7);
  return { ok: true, data, correctedBits: 1 };
}
