import { octetAt, popcount } from './bits';
import { LinkCodingError } from './errors';
import { tmRandomize, type TmRandomizer } from './randomizer';
import { rsDecode, rsEncode, type RsOptions } from './rs';

/** 131.0 section 9.3.1: the marker for uncoded, convolutional, Reed-Solomon and concatenated data. */
export const ASM: readonly number[] = [0x1a, 0xcf, 0xfc, 0x1d];
export const DEFAULT_ASM_ERRORS = 3;

export interface CaduOptions extends RsOptions {
  /** Default 'long'. 'none' only for legacy systems (section 5.2.1). */
  randomizer?: TmRandomizer | 'none';
}
export interface CaduDecodeOptions extends CaduOptions {
  /** Frame octets, when more bytes follow the CADU. Default: the codeblock is everything after the marker. */
  frameLength?: number;
  maxAsmErrors?: number;
}
export interface CaduDecoded {
  sync: boolean;
  ok: boolean;
  frame: Uint8Array;
  correctedSymbols: number;
}

function randomize(bytes: Uint8Array, kind: TmRandomizer | 'none'): Uint8Array {
  return kind === 'none' ? bytes : tmRandomize(bytes, kind);
}

function asmErrors(bytes: Uint8Array, offset: number): number {
  let errors = 0;
  for (let i = 0; i < ASM.length; i++) errors += popcount(octetAt(bytes, (offset + i) * 8) ^ ASM[i]);
  return errors;
}

/** Octet offset of the first marker within the error limit, or -1. Searches octet boundaries only. */
export function findAsm(bytes: Uint8Array, maxErrors = DEFAULT_ASM_ERRORS, from = 0): number {
  for (let i = Math.max(0, from); i + ASM.length <= bytes.length; i++) {
    if (asmErrors(bytes, i) <= maxErrors) return i;
  }
  return -1;
}

/** Marker, then the randomized Reed-Solomon codeblock. The marker is neither coded nor randomized. */
export function encodeCadu(frame: Uint8Array, options: CaduOptions = {}): Uint8Array {
  const block = randomize(rsEncode(frame, options), options.randomizer ?? 'long');
  const out = new Uint8Array(ASM.length + block.length);
  out.set(ASM);
  out.set(block, ASM.length);
  return out;
}

/** Decode the CADU that starts at the first octet. A wrong length is reported as not ok, not thrown. */
export function decodeCadu(bytes: Uint8Array, options: CaduDecodeOptions = {}): CaduDecoded {
  const failed = (sync: boolean): CaduDecoded => ({ sync, ok: false, frame: new Uint8Array(0), correctedSymbols: 0 });
  if (bytes.length < ASM.length || asmErrors(bytes, 0) > (options.maxAsmErrors ?? DEFAULT_ASM_ERRORS)) return failed(false);
  const depth = options.interleave ?? 1;
  const checks = 2 * (options.e ?? 16) * depth;
  const length = options.frameLength === undefined ? bytes.length - ASM.length : options.frameLength + checks;
  if (ASM.length + length > bytes.length) return failed(true);
  const block = randomize(bytes.subarray(ASM.length, ASM.length + length), options.randomizer ?? 'long');
  try {
    const result = rsDecode(block, options);
    return { sync: true, ok: result.ok, frame: result.data, correctedSymbols: result.corrected };
  } catch (error) {
    if (error instanceof LinkCodingError && error.code === 'length') return failed(true);
    throw error;
  }
}
