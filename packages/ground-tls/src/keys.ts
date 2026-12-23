// Key schedule and record protection for TLS_AES_128_GCM_SHA256 with X25519 and Ed25519, RFC 8446 sections 5 and 7.
import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { block, concat, TlsProblem, uint } from './wire';

const ascii = (s: string): Uint8Array => new TextEncoder().encode(s);
const hmac = (key: Uint8Array, data: Uint8Array): Uint8Array => new Uint8Array(createHmac('sha256', key).update(data).digest());
export const sha256 = (data: Uint8Array): Uint8Array => new Uint8Array(createHash('sha256').update(data).digest());

/** HKDF-Expand-Label for at most 32 bytes, which is one round of HKDF-Expand. */
const expand = (secret: Uint8Array, label: string, context: Uint8Array, length: number): Uint8Array =>
  hmac(secret, concat(uint(length, 2), block(1, ascii(`tls13 ${label}`)), block(1, context), Uint8Array.of(1))).slice(0, length);

const ZERO = new Uint8Array(32), NOTHING = new Uint8Array(0);
export interface Pair { client: Uint8Array; server: Uint8Array }

/** `hash` is the hash of all messages up to ServerHello. */
export function handshakeSecrets(shared: Uint8Array, hash: Uint8Array): Pair & { next: Uint8Array } {
  const secret = hmac(expand(hmac(ZERO, ZERO), 'derived', sha256(NOTHING), 32), shared);
  return { client: expand(secret, 'c hs traffic', hash, 32), server: expand(secret, 's hs traffic', hash, 32), next: expand(secret, 'derived', sha256(NOTHING), 32) };
}
/** `hash` is the hash of all messages up to the Finished of the server. */
export function trafficSecrets(next: Uint8Array, hash: Uint8Array): Pair {
  const master = hmac(next, ZERO);
  return { client: expand(master, 'c ap traffic', hash, 32), server: expand(master, 's ap traffic', hash, 32) };
}
export const nextSecret = (secret: Uint8Array): Uint8Array => expand(secret, 'traffic upd', NOTHING, 32);
export const finishedMac = (secret: Uint8Array, hash: Uint8Array): Uint8Array => hmac(expand(secret, 'finished', NOTHING, 32), hash);

/** One direction: a secret and the number of the next record. */
export interface Direction { secret: Uint8Array; sequence: number }

function parts(d: Direction): { key: Uint8Array; nonce: Uint8Array } {
  const nonce = expand(d.secret, 'iv', NOTHING, 12), number = uint(d.sequence, 8);
  for (let i = 0; i < 8; i++) nonce[4 + i] ^= number[i];
  d.sequence++;
  return { key: expand(d.secret, 'key', NOTHING, 16), nonce };
}
export function protect(d: Direction, type: number, data: Uint8Array): Uint8Array {
  const { key, nonce } = parts(d), head = concat(Uint8Array.of(23, 3, 3), uint(data.length + 17, 2));
  const c = createCipheriv('aes-128-gcm', key, nonce).setAAD(head);
  return concat(head, c.update(concat(data, Uint8Array.of(type))), c.final(), c.getAuthTag());
}
export function unprotect(d: Direction, head: Uint8Array, body: Uint8Array): { type: number; data: Uint8Array } {
  if (body.length < 17) throw new TlsProblem('bad_record_mac', 'a protected record is too short');
  const { key, nonce } = parts(d), c = createDecipheriv('aes-128-gcm', key, nonce).setAAD(head).setAuthTag(body.slice(-16));
  let plain: Uint8Array;
  try { plain = concat(c.update(body.slice(0, -16)), c.final()); } catch { throw new TlsProblem('bad_record_mac', 'a record was changed or has the wrong key'); }
  let end = plain.length;
  while (end && !plain[end - 1]) end--;
  if (!end) throw new TlsProblem('unexpected_message', 'a record without a type');
  if (end - 1 > 16_384) throw new TlsProblem('record_overflow', 'a record is too long');
  return { type: plain[end - 1], data: plain.slice(0, end - 1) };
}

const hex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'hex'));
/** Object identifier bytes: X25519 is 6e and Ed25519 is 70. */
const privateFrom = (seed: Uint8Array, curve: string): KeyObject =>
  createPrivateKey({ key: Buffer.from(concat(hex(`302e020100300506032b65${curve}04220420`), seed)), format: 'der', type: 'pkcs8' });
const rawPublic = (key: KeyObject): Uint8Array => Uint8Array.from(createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32));

export const ed25519 = (seed: Uint8Array): KeyObject => privateFrom(seed, '70');
export const sharePublic = (secret: Uint8Array): Uint8Array => rawPublic(privateFrom(secret, '6e'));
export function agree(secret: Uint8Array, peer: Uint8Array): Uint8Array {
  if (peer.length !== 32) throw new TlsProblem('illegal_parameter', 'a key share has the wrong length');
  try {
    const publicKey = createPublicKey({ key: Buffer.from(concat(hex('302a300506032b656e032100'), peer)), format: 'der', type: 'spki' });
    return new Uint8Array(diffieHellman({ privateKey: privateFrom(secret, '6e'), publicKey }));
  } catch { throw new TlsProblem('illegal_parameter', 'a key share is not usable'); }
}
