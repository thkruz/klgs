// ApplySecurity and ProcessSecurity of 355.0 for the two baseline modes of its annex E.
import { concat, readUint, uint } from './bytes';
import { IV_BYTES, MAC_BYTES, aesCmac, gcmOpen, gcmSeal, sameMac } from './crypto';
import { SecurityError } from './errors';
import { channelName, sameChannel, type Channel, type Link, type SaTable } from './sa';

const SPI_BYTES = 2;
export const TC_SEQUENCE_BYTES = 4;
/** Annex E1.1 and E2.1: SPI and 32-bit number on TC, SPI and 96-bit IV on TM, and a 128-bit MAC on both. */
export const SECURITY_LENGTHS: Readonly<Record<Link, { headerLength: number; trailerLength: number }>> = {
  tc: { headerLength: SPI_BYTES + TC_SEQUENCE_BYTES, trailerLength: MAC_BYTES },
  tm: { headerLength: SPI_BYTES + IV_BYTES, trailerLength: MAC_BYTES },
};

export interface PlainFrame {
  readonly link: Link;
  /** TC: 5 octets. TM: 6 octets, then the frame secondary header if there is one. */
  readonly primaryHeader: Uint8Array;
  /** The segment header of a TC frame, on a channel that has them. */
  readonly segmentHeader?: number;
  readonly data: Uint8Array;
}
export interface ProtectedParts { readonly securityHeader: Uint8Array; readonly data: Uint8Array; readonly securityTrailer: Uint8Array }
export interface ProtectedFrame extends Omit<PlainFrame, 'data'>, ProtectedParts {}

/** 355.0 section 3.3.3.2. The baseline modes never pad, so they never give `bad-padding`. */
export type SecurityStatus = 'ok' | 'bad-spi' | 'bad-mac' | 'bad-sequence' | 'bad-padding';
export type ProcessResult =
  | { readonly status: 'ok'; readonly spi: number; readonly counter: bigint; readonly channel: Channel; readonly data: Uint8Array }
  | { readonly status: Exclude<SecurityStatus, 'ok'>; readonly spi: number; readonly counter: bigint; readonly channel: Channel };

const HEADER_BYTES: Readonly<Record<Link, number>> = { tc: 5, tm: 6 };

/** Reads the channel from the frame header: 232.0 sections 4.1.2.5 and 4.1.2.6, 132.0 sections 4.1.2.2.3 and 4.1.2.3. */
export function channelOf(frame: Pick<PlainFrame, 'link' | 'primaryHeader' | 'segmentHeader'>): Channel {
  const { link, primaryHeader: h, segmentHeader } = frame;
  if (link === 'tc' ? h.length !== HEADER_BYTES.tc : h.length < HEADER_BYTES.tm) throw new SecurityError('MALFORMED', `${link}: wrong header length`);
  if (segmentHeader !== undefined && (link !== 'tc' || !Number.isInteger(segmentHeader) || segmentHeader < 0 || segmentHeader > 255)) throw new SecurityError('MALFORMED', `${link}: wrong segment header`);
  return link === 'tc'
    ? { link, scid: ((h[0] & 0x03) << 8) | h[1], vcid: h[2] >> 2, mapId: (segmentHeader ?? 0) & 0x3f }
    : { link, scid: ((h[0] & 0x3f) << 4) | (h[1] >> 4), vcid: (h[1] >> 1) & 0x07 };
}

/**
 * The frame up to its data field under the authentication bit mask of 355.0 section 4.2.2.6.2. The virtual channel, the
 * segment header and the security header without the IV are kept; every other header bit is zero. So the MAC does not
 * cover the spacecraft ID, the frame length, the frame counts or the bypass flag.
 */
export function maskedHeader(frame: Pick<PlainFrame, 'link' | 'primaryHeader' | 'segmentHeader'>, securityHeader: Uint8Array): Uint8Array {
  const { link, primaryHeader, segmentHeader } = frame;
  const head = new Uint8Array(primaryHeader.length);
  if (link === 'tc') head[2] = primaryHeader[2] & 0xfc;
  else head[1] = primaryHeader[1] & 0x0e;
  const security = securityHeader.slice();
  if (link === 'tm') security.fill(0, SPI_BYTES);
  return concat(head, segmentHeader === undefined ? new Uint8Array(0) : Uint8Array.of(segmentHeader), security);
}

/** Protects a frame with the SA its channel sends with, or with `spi`. Uses up one number, also if the frame is then lost. */
export function applySecurity(sas: SaTable, frame: PlainFrame, spi?: number): ProtectedParts & { readonly spi: number; readonly counter: bigint } {
  const channel = channelOf(frame);
  const chosen = spi ?? sas.sendingSa(channel);
  if (chosen === null) throw new SecurityError('NO_SA', `no SA sends on ${channelName(channel)}`);
  if (!sas.operationalFor(channel).includes(chosen)) throw new SecurityError('SA_STATE', `SA ${chosen} is not operational on ${channelName(channel)}`);
  const keyId = sas.list().find((s) => s.spi === chosen)!.keyId!;
  const counter = sas.takeNext(chosen);
  const number = uint(counter, frame.link === 'tc' ? TC_SEQUENCE_BYTES : IV_BYTES);
  const securityHeader = concat(uint(chosen, SPI_BYTES), number);
  const covered = maskedHeader(frame, securityHeader);
  return sas.keys.use(keyId, ['active'], (key) => {
    if (frame.link === 'tc') return { spi: chosen, counter, securityHeader, data: frame.data.slice(), securityTrailer: aesCmac(key, concat(covered, frame.data)) };
    // 355.0 section 4.2.3.2.2.3: the masked headers are the additional data, the data field is the plaintext.
    const { ciphertext, mac } = gcmSeal(key, number, frame.data, covered);
    return { spi: chosen, counter, securityHeader, data: ciphertext, securityTrailer: mac };
  });
}

/** Checks the SA, then the MAC, then the number (355.0 section 4.2.4). The stored number moves only when all are good. */
export function processSecurity(sas: SaTable, frame: ProtectedFrame): ProcessResult {
  const channel = channelOf(frame);
  const { link, securityHeader, data, securityTrailer } = frame;
  const spi = securityHeader.length >= SPI_BYTES ? Number(readUint(securityHeader.subarray(0, SPI_BYTES))) : 0;
  const number = securityHeader.slice(SPI_BYTES);
  const counter = readUint(number);
  const seen = { spi, counter, channel };
  if (sas.sends(link)) throw new SecurityError('SA_LINK', `the ${sas.side} does not receive ${link}`);
  const sa = sas.list().find((s) => s.spi === spi);
  const known = sa && sa.link === link && sa.state === 'operational' && sa.keyId !== null && sas.keys.state(sa.keyId) === 'active'
    && sa.channels.some((c) => sameChannel(c, channel));
  if (!known) return { status: 'bad-spi', ...seen };
  // A frame too short for its header and trailer has no MAC to check.
  const { headerLength, trailerLength } = SECURITY_LENGTHS[link];
  if (securityHeader.length !== headerLength || securityTrailer.length !== trailerLength) return { status: 'bad-mac', ...seen };
  const covered = maskedHeader(frame, securityHeader);
  const plain = sas.keys.use(sa.keyId!, ['active'], (key) => (link === 'tc'
    ? (sameMac(aesCmac(key, concat(covered, data)), securityTrailer) ? data.slice() : null)
    : gcmOpen(key, number, data, securityTrailer, covered)));
  if (!plain) return { status: 'bad-mac', ...seen };
  if (!sas.inWindow(spi, counter)) return { status: 'bad-sequence', ...seen };
  sas.accept(spi, counter);
  return { status: 'ok', ...seen, data: plain };
}

/** Splits what follows the frame header (and segment header) for a decoder that does not know the security fields. */
export function splitProtected(link: Link, field: Uint8Array): ProtectedParts {
  const { headerLength, trailerLength } = SECURITY_LENGTHS[link];
  const end = Math.max(headerLength, field.length - trailerLength);
  return { securityHeader: field.slice(0, headerLength), data: field.slice(headerLength, end), securityTrailer: field.slice(end) };
}
