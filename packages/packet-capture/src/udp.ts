import { checkUint, concat, view } from './bytes';
import { transportChecksum } from './checksum';
import { ipv4Frame, PROTOCOL } from './ipv4';
import type { Endpoint } from './ipv4';

export interface UdpOptions { source: Endpoint; destination: Endpoint; payload: Uint8Array; ipId?: number }

/** A UDP header and payload. */
export function udpSegment(o: UdpOptions): Uint8Array {
  const header = new Uint8Array(8);
  const v = view(header);
  v.setUint16(0, checkUint(o.source.port, 16, 'port'));
  v.setUint16(2, checkUint(o.destination.port, 16, 'port'));
  v.setUint16(4, checkUint(8 + o.payload.length, 16, 'UDP length'));
  const segment = concat([header, o.payload]);
  // RFC 768: zero means "no checksum", so a computed zero is sent as all ones.
  view(segment).setUint16(6, transportChecksum(o.source.ip, o.destination.ip, PROTOCOL.UDP, segment) || 0xffff);
  return segment;
}

/** A complete Ethernet frame with one UDP datagram. */
export const udpFrame = (o: UdpOptions): Uint8Array => ipv4Frame(o.source, o.destination, PROTOCOL.UDP, udpSegment(o), o.ipId);
