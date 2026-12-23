import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { checkUint, concat } from './bytes';

export interface SelfSignedCertificate { /** PEM text. */ cert: string; /** PEM text, PKCS #8. */ key: string }

// The few DER pieces an X.509 certificate (RFC 5280) needs, because Node can read certificates but not make them.
export function der(tag: number, ...parts: Uint8Array[]): Uint8Array {
  const body = concat(parts);
  const n = checkUint(body.length, 16, 'certificate length');
  const length = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
  return concat([Uint8Array.of(tag, ...length), body]);
}
const SEQUENCE = 0x30;
const hex = (s: string): Uint8Array => Buffer.from(s, 'hex');
const ascii = (s: string): Uint8Array => Buffer.from(s, 'ascii');
const ECDSA_WITH_SHA256 = der(SEQUENCE, der(6, hex('2a8648ce3d040302')));
const COMMON_NAME = hex('550403');
const SUBJECT_ALT_NAME = hex('551d11');

/** GeneralizedTime after 2049 and UTCTime before, as RFC 5280 section 4.1.2.5 asks. */
export function time(d: Date): Uint8Array {
  const digits = d.toISOString().replace(/\.\d+/, '').replace(/[-:T]/g, '');
  return d.getUTCFullYear() >= 2050 ? der(0x18, ascii(digits)) : der(0x17, ascii(digits.slice(2)));
}

/** Makes a new P-256 key and a certificate for one host name, signed with that key. For simulated servers only. */
export function selfSignedCertificate(host: string, notBefore: Date, notAfter: Date): SelfSignedCertificate {
  if (!/^[a-z0-9.-]{1,64}$/i.test(host)) throw new RangeError(`not a host name of 1 to 64 characters: ${host}`);
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const serial = randomBytes(8);
  serial[0] = (serial[0] & 0x7f) | 0x40; // Positive, with no leading zero byte.
  const name = der(SEQUENCE, der(0x31, der(SEQUENCE, der(6, COMMON_NAME), der(0x0c, ascii(host)))));
  const altName = der(SEQUENCE, der(6, SUBJECT_ALT_NAME), der(4, der(SEQUENCE, der(0x82, ascii(host)))));
  const body = der(
    SEQUENCE,
    der(0xa0, der(2, Uint8Array.of(2))), der(2, serial), ECDSA_WITH_SHA256, name,
    der(SEQUENCE, time(notBefore), time(notAfter)), name,
    publicKey.export({ format: 'der', type: 'spki' }), der(0xa3, der(SEQUENCE, altName)),
  );
  const signed = der(SEQUENCE, body, ECDSA_WITH_SHA256, der(3, Uint8Array.of(0), sign('sha256', body, privateKey)));
  const lines = Buffer.from(signed).toString('base64').replace(/.{64}(?=.)/g, '$&\n');
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
  };
}
