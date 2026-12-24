// Cryptography for a page. The browser's own (WebCrypto) only answers later, and the space link needs its frames at once.
import { cbc, ecb, gcm } from '@noble/ciphers/aes.js';
import { equalBytes as nobleEqual } from '@noble/ciphers/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

const TAG_BYTES = 16, KEY_BYTES = 32;
/** crypto.getRandomValues refuses more than this at once. */
const DRAW_BYTES = 65_536;

export function randomBytes(size: number): Uint8Array {
  const out = new Uint8Array(size);
  for (let at = 0; at < size; at += DRAW_BYTES) crypto.getRandomValues(out.subarray(at, at + DRAW_BYTES));
  return out;
}

/** A whole number from 0 to below `max`, each as likely. */
export function randomInt(max: number): number {
  if (!Number.isInteger(max) || max < 1 || max > 2 ** 32) throw new RangeError(`randomInt: ${max} is not from 1 to 2^32`);
  const fair = 2 ** 32 - (2 ** 32 % max), draw = new Uint32Array(1);
  do crypto.getRandomValues(draw); while (draw[0] >= fair);
  return draw[0] % max;
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) throw new RangeError('equalBytes: the lengths differ');
  return nobleEqual(a, b);
}

export function sha256Hex(...parts: readonly (string | Uint8Array)[]): string {
  const hash = sha256.create();
  for (const p of parts) hash.update(typeof p === 'string' ? utf8ToBytes(p) : p);
  return bytesToHex(hash.digest());
}

/** The library also takes shorter keys, for AES-128 and AES-192. */
function aes256(key: Uint8Array): Uint8Array {
  if (key.length !== KEY_BYTES) throw new RangeError('Invalid key length');
  return key;
}
export const aesEcb = (key: Uint8Array, data: Uint8Array): Uint8Array => ecb(aes256(key), { disablePadding: true }).encrypt(data);
export const aesCbc = (key: Uint8Array, data: Uint8Array): Uint8Array => cbc(aes256(key), new Uint8Array(16), { disablePadding: true }).encrypt(data);

export const gcmEncrypt = (key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Uint8Array => gcm(aes256(key), iv, aad).encrypt(plaintext);
export function gcmDecrypt(key: Uint8Array, iv: Uint8Array, sealed: Uint8Array, aad: Uint8Array): Uint8Array | null {
  if (sealed.length < TAG_BYTES) return null;
  const cipher = gcm(aes256(key), iv, aad);
  try { return cipher.decrypt(sealed); } catch { return null; }
}
