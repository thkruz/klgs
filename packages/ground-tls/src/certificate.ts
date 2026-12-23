// Certificates for simulated machines: RFC 5280, with the node id of RFC 9174 section 4.4.
import { createPublicKey, sign, X509Certificate } from 'node:crypto';
import { der, time } from '@klgs/packet-capture/certificate';
import { ed25519, sha256 } from './keys';
import { concat, same } from './wire';

/** PEM text. `key` is secret: keep it in the options of a program, never in a saved network. */
export interface Identity { cert: string; key: string }

const hex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'hex'));
const ascii = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'latin1'));
const SEQUENCE = 0x30, OID = 6, OCTETS = 4;
const ED25519 = der(SEQUENCE, der(OID, hex('2b6570')));
/** id-on-bundleEID and id-kp-bundleSecurity, RFC 9174 appendix B. */
const BUNDLE_EID = hex('2b0601050507080b'), BUNDLE_SECURITY = hex('2b06010505070323');
const SUBJECT_ALT_NAME = hex('551d11'), KEY_USAGE = hex('551d0f');
/** Purposes of a certificate, RFC 5280 section 4.2.1.12 and RFC 9174 section 4.4.2.1. */
export const SERVER_AUTH = '1.3.6.1.5.5.7.3.1', CLIENT_AUTH = '1.3.6.1.5.5.7.3.2', BUNDLE_SECURITY_PURPOSE = '1.3.6.1.5.5.7.3.35';

interface Item { tag: number; body: Uint8Array; whole: Uint8Array }
/** The items inside a DER value. Throws on wrong lengths. */
function items(bytes: Uint8Array): Item[] {
  const out: Item[] = [];
  for (let at = 0; at < bytes.length;) {
    const start = at, tag = bytes[at++];
    let length = bytes[at++];
    if (length > 0x80 && length <= 0x83) { let n = length & 3; length = 0; while (n--) length = length * 256 + bytes[at++]; }
    if (!(length >= 0 && length !== 0x80 && at + length <= bytes.length)) throw new RangeError('not a valid certificate');
    out.push({ tag, body: bytes.slice(at, at + length), whole: bytes.slice(start, at + length) });
    at += length;
  }
  return out;
}
/** Fields of a version 3 certificate: version, serial, algorithm, issuer, validity, subject, key, extensions. */
function fields(cert: Uint8Array): Item[] {
  const all = items(items(items(cert)[0].body)[0].body);
  if (all[0]?.tag !== 0xa0 || items(all[0].body)[0]?.body[0] !== 2 || all.length < 7) throw new RangeError('not a version 3 certificate');
  return all;
}
/** The value of an extension, or undefined. */
function extensionOf(cert: Uint8Array, id: Uint8Array): Uint8Array | undefined {
  const extensions = fields(cert).find((x) => x.tag === 0xa3);
  return (extensions ? items(items(extensions.body)[0].body) : []).map((x) => items(x.body)).find((x) => same(x[0].body, id))?.at(-1)?.body;
}
/** Node ids in a certificate. */
export function nodeIds(cert: Uint8Array): string[] {
  const names = extensionOf(cert, SUBJECT_ALT_NAME);
  if (!names) return [];
  return items(items(names)[0].body).filter((x) => x.tag === 0xa0).map((x) => items(x.body)).filter((x) => same(x[0].body, BUNDLE_EID))
    .map((x) => Buffer.from(items(x[1].body)[0].body).toString('latin1'));
}

export interface CertificateOptions {
  /** Name to show. */
  name: string;
  /** Host names. */
  hosts?: string[];
  /** Node id, such as `ipn:10.0`. */
  nodeId?: string;
  /** 32 bytes that make the key. The same bytes give the same key and the same certificate. */
  seed: Uint8Array;
  notBefore: Date;
  notAfter: Date;
  /** Default: signed with its own key. */
  issuer?: Identity;
  /** It can sign other certificates. */
  authority?: boolean;
}

/** Makes an Ed25519 key and its certificate. For simulated machines only. */
export function issueCertificate(o: CertificateOptions): Identity {
  if (o.seed.length !== 32) throw new RangeError('the seed must have 32 bytes');
  if (!(o.notBefore < o.notAfter)) throw new RangeError('a certificate must end after it starts');
  for (const x of [...(o.hosts ?? []), ...(o.nodeId ? [o.nodeId] : [])]) if (!/^[\x21-\x7e]{1,255}$/.test(x)) throw new RangeError(`not a name for a certificate: ${x}`);
  const key = ed25519(o.seed), spki = Uint8Array.from(createPublicKey(key).export({ format: 'der', type: 'spki' }));
  const issuer = o.issuer && new X509Certificate(o.issuer.cert);
  const keyId = (k: Uint8Array): Uint8Array => sha256(k).slice(0, 20);
  const issuerKey = issuer ? Uint8Array.from(issuer.publicKey.export({ format: 'der', type: 'spki' })) : spki;
  const subject = der(SEQUENCE, der(0x31, der(SEQUENCE, der(OID, hex('550403')), der(0x0c, new TextEncoder().encode(o.name)))));
  const extension = (id: string | Uint8Array, critical: boolean, value: Uint8Array): Uint8Array =>
    der(SEQUENCE, der(OID, typeof id === 'string' ? hex(id) : id), ...(critical ? [der(1, Uint8Array.of(255))] : []), der(OCTETS, value));
  const names = [
    ...(o.nodeId ? [der(0xa0, der(OID, BUNDLE_EID), der(0xa0, der(0x16, ascii(o.nodeId))))] : []),
    ...(o.hosts ?? []).map((x) => der(0x82, ascii(x))),
  ];
  const purposes = ['2b06010505070301', '2b06010505070302'].map(hex).concat(o.nodeId ? [BUNDLE_SECURITY] : []);
  const extensions = [
    extension('551d13', true, der(SEQUENCE, ...(o.authority ? [der(1, Uint8Array.of(255))] : []))),
    extension(KEY_USAGE, true, der(3, o.authority ? hex('0204') : hex('0780'))),
    ...(o.authority ? [] : [extension('551d25', false, der(SEQUENCE, ...purposes.map((x) => der(OID, x))))]),
    ...(names.length ? [extension(SUBJECT_ALT_NAME, false, der(SEQUENCE, ...names))] : []),
    extension('551d0e', false, der(OCTETS, keyId(spki))),
    extension('551d23', false, der(SEQUENCE, der(0x80, keyId(issuerKey)))),
  ];
  // The serial number follows from everything else, so that it repeats, and no two certificates share one.
  const serial = sha256(concat(spki, issuerKey, subject, time(o.notBefore), time(o.notAfter), ...extensions)).slice(0, 8);
  serial[0] = (serial[0] & 0x7f) | 0x40;
  const body = der(
    SEQUENCE, der(0xa0, der(2, Uint8Array.of(2))), der(2, serial), ED25519, issuer ? fields(issuer.raw)[5].whole : subject,
    der(SEQUENCE, time(o.notBefore), time(o.notAfter)), subject, spki, der(0xa3, der(SEQUENCE, ...extensions)),
  );
  const cert = der(SEQUENCE, body, ED25519, der(3, Uint8Array.of(0), sign(null, body, o.issuer ? o.issuer.key : key)));
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${Buffer.from(cert).toString('base64').replace(/.{64}(?=.)/g, '$&\n')}\n-----END CERTIFICATE-----\n`,
    key: key.export({ format: 'pem', type: 'pkcs8' }).toString(),
  };
}

export const pemToDer = (pem: string): Uint8Array[] =>
  [...pem.matchAll(/-----BEGIN CERTIFICATE-----([^-]+)-----END CERTIFICATE-----/g)].map((m) => Uint8Array.from(Buffer.from(m[1], 'base64')));

/**
 * Reads the DER bytes of a certificate, and throws when they are anything else. `X509Certificate` also takes PEM text from the middle of
 * its input, and would then read another certificate than the rest of this file does.
 */
export function readCertificate(bytes: Uint8Array): X509Certificate {
  const cert = new X509Certificate(bytes);
  if (!same(cert.raw, bytes)) throw new RangeError('not a valid certificate');
  fields(bytes);
  return cert;
}

/** The reason why a certificate is not good, or null. `trust` has authorities, or single certificates that are trusted as they are. */
export function certificateProblem(chain: readonly Uint8Array[], o: CheckOptions): string | null {
  // The bytes come from the other end. Whatever node:crypto cannot read is a bad certificate.
  try { return check(chain, o); } catch { return 'not a valid certificate'; }
}
export interface CheckOptions { trust: readonly string[]; nowMs: number; host?: string; /** Object identifier. */ purpose?: string }

function check(chain: readonly Uint8Array[], o: CheckOptions): string | null {
  const trusted = o.trust.flatMap(pemToDer).map((x) => new X509Certificate(x));
  const all = chain.map(readCertificate);
  const outside = (x: X509Certificate): string | null => (o.nowMs < Date.parse(x.validFrom) ? 'not valid yet' : o.nowMs > Date.parse(x.validTo) ? 'expired' : null);
  let at = all[0];
  const date = outside(at);
  if (date) return date;
  for (let step = 0; !trusted.some((t) => t.raw.equals(at.raw)); step++) {
    const signs = (x: X509Certificate): boolean => x.ca && at.checkIssued(x) && at.verify(x.publicKey);
    // An authority can renew its certificate with the same key, so more than one can fit. One with good dates goes first.
    const fit = [...trusted, ...all.slice(1).filter((x) => x !== at)].filter(signs), next = fit.find((x) => !outside(x)) ?? fit[0];
    if (!next || step > 4) return 'unknown issuer';
    const problem = outside(next);
    if (problem) return `issuer ${problem}`;
    at = next;
  }
  const usage = extensionOf(chain[0], KEY_USAGE), purposes = all[0].keyUsage as string[] | undefined;
  if (usage && !(items(usage)[0].body[1] & 0x80)) return 'not for signatures';
  if (o.purpose && purposes && !purposes.includes(o.purpose)) return 'for another purpose';
  if (o.host !== undefined && !all[0].checkHost(o.host)) return 'for another host';
  return null;
}
