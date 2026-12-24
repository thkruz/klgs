// Cryptography through Node. crypto.browser.ts has the same functions for a page. test/crypto.test.ts compares the two.
import { createCipheriv, createDecipheriv, createHash, randomBytes as nodeRandomBytes, timingSafeEqual } from 'node:crypto';

export { randomInt } from 'node:crypto';

const TAG_BYTES = 16;
const join = (a: Uint8Array, b: Uint8Array): Uint8Array => { const out = new Uint8Array(a.length + b.length); out.set(a); out.set(b, a.length); return out; };

export const randomBytes = (size: number): Uint8Array => new Uint8Array(nodeRandomBytes(size));

/** Compares without a data-dependent exit. Both must have the same length. */
export const equalBytes = (a: Uint8Array, b: Uint8Array): boolean => timingSafeEqual(a, b);

/** Hash of the parts one after the other; a text counts as UTF-8. */
export function sha256Hex(...parts: readonly (string | Uint8Array)[]): string {
  const hash = createHash('sha256');
  for (const p of parts) hash.update(p);
  return hash.digest('hex');
}

function encryptBlocks(mode: 'aes-256-ecb' | 'aes-256-cbc', key: Uint8Array, data: Uint8Array): Uint8Array {
  const cipher = createCipheriv(mode, key, mode === 'aes-256-ecb' ? null : new Uint8Array(16));
  cipher.setAutoPadding(false);
  return join(cipher.update(data), cipher.final());
}
/** AES-256 of whole blocks, each on its own. For subkeys, never for a message. */
export const aesEcb = (key: Uint8Array, data: Uint8Array): Uint8Array => encryptBlocks('aes-256-ecb', key, data);
/** AES-256 in CBC mode of whole blocks, with an IV of zeros, as a CMAC needs it. */
export const aesCbc = (key: Uint8Array, data: Uint8Array): Uint8Array => encryptBlocks('aes-256-cbc', key, data);

/** AES-256-GCM: the ciphertext, then the tag of 16 octets. */
export function gcmEncrypt(key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Uint8Array {
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const text = join(cipher.update(plaintext), cipher.final());
  return join(text, cipher.getAuthTag());
}
/** The plaintext, or null when the tag does not match. */
export function gcmDecrypt(key: Uint8Array, iv: Uint8Array, sealed: Uint8Array, aad: Uint8Array): Uint8Array | null {
  if (sealed.length < TAG_BYTES) return null;
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(aad);
  decipher.setAuthTag(sealed.subarray(-TAG_BYTES));
  const head = decipher.update(sealed.subarray(0, -TAG_BYTES));
  try { return join(head, decipher.final()); } catch { return null; }
}
