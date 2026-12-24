// AES-CMAC (NIST SP 800-38B) and AES-GCM (SP 800-38D) with 256-bit keys, on the AES of the computer: @klgs/host/crypto.
import { aesCbc, aesEcb, equalBytes, gcmDecrypt, gcmEncrypt, randomBytes } from '@klgs/host/crypto';
import { concat } from './bytes';

export const KEY_BYTES = 32;
export const MAC_BYTES = 16;
export const IV_BYTES = 12;

export type RandomSource = (size: number) => Uint8Array;
export const systemRandom: RandomSource = randomBytes;

function checkKey(key: Uint8Array): void {
  if (key.length !== KEY_BYTES) throw new RangeError(`an AES-256 key has ${KEY_BYTES} octets, not ${key.length}`);
}

/** One left shift in GF(2^128), SP 800-38B section 6.1. */
function double(block: Uint8Array): Uint8Array {
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = ((block[i] << 1) | ((block[i + 1] ?? 0) >> 7)) & 0xff;
  if (block[0] & 0x80) out[15] ^= 0x87;
  return out;
}

export function cmacSubkeys(key: Uint8Array): { k1: Uint8Array; k2: Uint8Array } {
  checkKey(key);
  const k1 = double(aesEcb(key, new Uint8Array(16)));
  return { k1, k2: double(k1) };
}

export function aesCmac(key: Uint8Array, message: Uint8Array): Uint8Array {
  const { k1, k2 } = cmacSubkeys(key);
  const blocks = Math.max(1, Math.ceil(message.length / 16));
  const padded = new Uint8Array(blocks * 16);
  padded.set(message);
  const whole = message.length === blocks * 16;
  if (!whole) padded[message.length] = 0x80;
  const mask = whole ? k1 : k2;
  const last = padded.length - 16;
  for (let i = 0; i < 16; i++) padded[last + i] ^= mask[i];
  return aesCbc(key, padded).slice(-16);
}

/** Compares without a data-dependent exit, so timing tells nothing about how much of a forged MAC was right. */
export function sameMac(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && equalBytes(a, b);
}

export function gcmSeal(key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array, aad: Uint8Array = new Uint8Array(0)): { ciphertext: Uint8Array; mac: Uint8Array } {
  checkKey(key);
  if (iv.length !== IV_BYTES) throw new RangeError(`the IV has ${IV_BYTES} octets, not ${iv.length}`);
  const sealed = gcmEncrypt(key, iv, plaintext, aad);
  return { ciphertext: sealed.slice(0, -MAC_BYTES), mac: sealed.slice(-MAC_BYTES) };
}

/** The plaintext, or null when the MAC does not match. */
export function gcmOpen(key: Uint8Array, iv: Uint8Array, ciphertext: Uint8Array, mac: Uint8Array, aad: Uint8Array = new Uint8Array(0)): Uint8Array | null {
  checkKey(key);
  if (iv.length !== IV_BYTES) throw new RangeError(`the IV has ${IV_BYTES} octets, not ${iv.length}`);
  if (mac.length !== MAC_BYTES) return null;
  return gcmDecrypt(key, iv, concat(ciphertext, mac), aad);
}
