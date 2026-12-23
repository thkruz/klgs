import { bchDecode, bchEncode, BCH_CODEWORD_OCTETS, BCH_INFORMATION_OCTETS, type BchMode } from './bch';
import { octetAt, popcount } from './bits';
import { LinkCodingError } from './errors';
import { tcRandomize } from './randomizer';

/** 231.0 section 5.2.2.2. */
export const CLTU_START: readonly number[] = [0xeb, 0x90];
/** Section 5.2.4.1: chosen so that the decoder rejects it. */
export const CLTU_TAIL: readonly number[] = [0xc5, 0xc5, 0xc5, 0xc5, 0xc5, 0xc5, 0xc5, 0x79];
/** Section 3.4.2: alternating bits starting with a zero. */
const FILL = 0x55;
// A rejected word this close to the tail is reported as the tail.
const TAIL_ERRORS = 4;

export interface CltuOptions {
  /** Managed per physical channel (section 6.1). Default false. */
  randomize?: boolean;
}
export interface CltuDecodeOptions extends CltuOptions {
  /** Default 'sec'. */
  mode?: BchMode;
}
export interface CltuDecoded {
  /** Bit offset of the start sequence, or -1 when there is none. */
  start: number;
  /** Decoded information octets, fill included; the frame length field tells where the frame ends. */
  frameBytes: Uint8Array;
  correctedBits: number;
  codewords: number;
  /** Why decoding stopped: the tail sequence, a rejected codeword, or no more input (also with no start). */
  ended: 'tail' | 'reject' | 'end';
}

/**
 * Start sequence, codewords, tail sequence. Only the frame is randomized (section 6.3.1); the fill is added
 * afterwards, which section 3.4.3 allows.
 */
export function encodeCltu(frame: Uint8Array, options: CltuOptions = {}): Uint8Array {
  if (frame.length === 0) throw new LinkCodingError('length', 'a CLTU needs at least one frame octet');
  const count = Math.ceil(frame.length / BCH_INFORMATION_OCTETS);
  const data = new Uint8Array(count * BCH_INFORMATION_OCTETS).fill(FILL);
  data.set(options.randomize ? tcRandomize(frame) : frame);
  const out = new Uint8Array(CLTU_START.length + count * BCH_CODEWORD_OCTETS + CLTU_TAIL.length);
  out.set(CLTU_START);
  for (let i = 0; i < count; i++) {
    const info = data.subarray(i * BCH_INFORMATION_OCTETS, (i + 1) * BCH_INFORMATION_OCTETS);
    out.set(bchEncode(info), CLTU_START.length + i * BCH_CODEWORD_OCTETS);
  }
  out.set(CLTU_TAIL, out.length - CLTU_TAIL.length);
  return out;
}

/** Search bit by bit for one CLTU and decode it (section 5.3). */
export function decodeCltu(bytes: Uint8Array, options: CltuDecodeOptions = {}): CltuDecoded {
  const mode = options.mode ?? 'sec';
  // Section 5.3, note 1: one error in the start sequence only in the correcting mode.
  const allowed = mode === 'sec' ? 1 : 0;
  const bits = bytes.length * 8;
  let start = -1;
  for (let at = 0; at + 16 <= bits; at++) {
    const errors = popcount(octetAt(bytes, at) ^ CLTU_START[0]) + popcount(octetAt(bytes, at + 8) ^ CLTU_START[1]);
    if (errors <= allowed) {
      start = at;
      break;
    }
  }
  const data: number[] = [];
  let correctedBits = 0;
  let codewords = 0;
  let ended: CltuDecoded['ended'] = 'end';
  const word = new Uint8Array(BCH_CODEWORD_OCTETS);
  for (let at = start + 16; start >= 0 && at + 8 * BCH_CODEWORD_OCTETS <= bits; at += 8 * BCH_CODEWORD_OCTETS) {
    for (let i = 0; i < word.length; i++) word[i] = octetAt(bytes, at + 8 * i);
    const decoded = bchDecode(word, mode);
    if (!decoded.ok) {
      const distance = word.reduce((sum, v, i) => sum + popcount(v ^ CLTU_TAIL[i]), 0);
      ended = distance <= TAIL_ERRORS ? 'tail' : 'reject';
      break;
    }
    data.push(...decoded.data);
    correctedBits += decoded.correctedBits;
    codewords++;
  }
  const plain = Uint8Array.from(data);
  return { start, frameBytes: options.randomize ? tcRandomize(plain) : plain, correctedBits, codewords, ended };
}
