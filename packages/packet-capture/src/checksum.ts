import { concat, view } from './bytes';
import { ipv4Bytes } from './addresses';

/** The Internet checksum of RFC 1071. Over data that already holds its checksum the result is 0. */
export function internetChecksum(data: Uint8Array): number {
  const v = view(data);
  let sum = 0;
  for (let i = 0; i + 1 < data.length; i += 2) sum += v.getUint16(i);
  if (data.length % 2) sum += data[data.length - 1] << 8;
  while (sum > 0xffff) sum = (sum % 0x10000) + Math.floor(sum / 0x10000);
  return ~sum & 0xffff;
}

/** Checksum of a UDP or TCP segment with its IPv4 pseudo header. */
export function transportChecksum(sourceIp: string, destinationIp: string, protocol: number, segment: Uint8Array): number {
  const tail = Uint8Array.of(0, protocol, segment.length >> 8, segment.length & 0xff);
  return internetChecksum(concat([ipv4Bytes(sourceIp), ipv4Bytes(destinationIp), tail, segment]));
}
