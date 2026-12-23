// AES-CMAC (NIST SP 800-38B) and AES-GCM (SP 800-38D) with 256-bit keys, on the AES of node:crypto.
import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';
import { concat } from './bytes';

export const KEY_BYTES = 32;
export const MAC_BYTES = 16;
export const IV_BYTES = 12;

export type RandomSource = (size: number) => Uint8Array;
export const systemRandom: RandomSource = (size) => new Uint8Array(randomBytes(size));

function checkKey(key: Uint8Array): void {
  if (key.length !== KEY_BYTES) throw new RangeError(`an AES-256 key has ${KEY_BYTES} octets, not ${key.length}`);
}

function encryptBlocks(mode: 'aes-256-ecb' | 'aes-256-cbc', key: Uint8Array, data: Uint8Array): Uint8Array {
  const cipher = createCipheriv(mode, key, mode === 'aes-256-ecb' ? null : new Uint8Array(16));
  cipher.setAutoPadding(false);
  return concat(cipher.update(data), cipher.final());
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
  const k1 = double(encryptBlocks('aes-256-ecb', key, new Uint8Array(16)));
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
  return encryptBlocks('aes-256-cbc', key, padded).slice(-16);
}

/** Compares without a data-dependent exit, so timing tells nothing about how much of a forged MAC was right. */
export function sameMac(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

export function gcmSeal(key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array, aad: Uint8Array = new Uint8Array(0)): { ciphertext: Uint8Array; mac: Uint8Array } {
  checkKey(key);
  if (iv.length !== IV_BYTES) throw new RangeError(`the IV has ${IV_BYTES} octets, not ${iv.length}`);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: MAC_BYTES });
  cipher.setAAD(aad);
  const ciphertext = concat(cipher.update(plaintext), cipher.final());
  return { ciphertext, mac: new Uint8Array(cipher.getAuthTag()) };
}

/** The plaintext, or null when the MAC does not match. */
export function gcmOpen(key: Uint8Array, iv: Uint8Array, ciphertext: Uint8Array, mac: Uint8Array, aad: Uint8Array = new Uint8Array(0)): Uint8Array | null {
  checkKey(key);
  if (iv.length !== IV_BYTES) throw new RangeError(`the IV has ${IV_BYTES} octets, not ${iv.length}`);
  if (mac.length !== MAC_BYTES) return null;
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: MAC_BYTES });
  decipher.setAAD(aad);
  decipher.setAuthTag(mac);
  const head = decipher.update(ciphertext);
  try { return concat(head, decipher.final()); } catch { return null; }
}
