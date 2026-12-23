import { ipv4Bytes } from './addresses';
import { checkUint, view } from './bytes';

const SECONDS_1900_TO_1970 = 2_208_988_800n;

/** NTP time (RFC 5905 section 6): seconds since 1900 and a binary fraction, 32 bits each. The seconds wrap in 2036. */
export function ntpTimestamp(timeNs: bigint): bigint {
  if (timeNs < 0n) throw new RangeError('time is before 1970');
  const seconds = timeNs / 1_000_000_000n + SECONDS_1900_TO_1970;
  return ((seconds & 0xffffffffn) << 32n) | (((timeNs % 1_000_000_000n) << 32n) / 1_000_000_000n);
}

/** The 48-byte UDP payload of a version 4 client request. Times are nanoseconds since 1970. */
export function ntpRequest(transmitNs: bigint): Uint8Array {
  const b = new Uint8Array(48);
  b[0] = (4 << 3) | 3;
  view(b).setBigUint64(40, ntpTimestamp(transmitNs));
  return b;
}

export interface NtpResponseOptions {
  /** The client's request. Its transmit time comes back as the origin time. */
  request: Uint8Array;
  receiveNs: bigint;
  transmitNs: bigint;
  /** Last time the server set its own clock. Default 16 s before `receiveNs`. */
  referenceNs?: bigint;
  /** Address of the server's own time source. */
  referenceIp: string;
  /** Default 2. The reference is an address, so 2 to 15. */
  stratum?: number;
}

/** The 48-byte UDP payload of a version 4 server response. */
export function ntpResponse(o: NtpResponseOptions): Uint8Array {
  if (o.request.length < 48) throw new RangeError('an NTP request has at least 48 bytes');
  const stratum = checkUint(o.stratum ?? 2, 8, 'stratum');
  if (stratum < 2 || stratum > 15) throw new RangeError('stratum must be from 2 to 15');
  const b = new Uint8Array(48);
  const v = view(b);
  b[0] = (4 << 3) | 4;
  b[1] = stratum;
  b[2] = o.request[2]; // Poll interval, copied from the request.
  b[3] = 0xec; // Precision 2^-20 s.
  v.setUint32(4, 0x0000_0080); // Root delay, about 2 ms in 1/65536 s.
  v.setUint32(8, 0x0000_0040); // Root dispersion, about 1 ms.
  b.set(ipv4Bytes(o.referenceIp), 12);
  v.setBigUint64(16, ntpTimestamp(o.referenceNs ?? o.receiveNs - 16_000_000_000n));
  b.set(o.request.subarray(40, 48), 24);
  v.setBigUint64(32, ntpTimestamp(o.receiveNs));
  v.setBigUint64(40, ntpTimestamp(o.transmitNs));
  return b;
}
