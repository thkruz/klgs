import { ipv4Bytes, macFromIp } from './addresses';
import { checkUint, concat, view } from './bytes';
import { internetChecksum } from './checksum';
import { ETHERTYPE, ethernetFrame } from './ethernet';

export const PROTOCOL = { TCP: 6, UDP: 17 } as const;

/** One end of a UDP or TCP exchange. The MAC address follows from the IP address unless given. */
export interface Endpoint { ip: string; port: number; mac?: string }

export interface Ipv4Options {
  sourceIp: string;
  destinationIp: string;
  protocol: number;
  payload: Uint8Array;
  /** Identification field. Default 0. */
  id?: number;
  /** Time to live. Default 64. */
  ttl?: number;
}

/** An IPv4 packet with a 20-byte header and the "do not fragment" flag. */
export function ipv4Packet(o: Ipv4Options): Uint8Array {
  const h = new Uint8Array(20);
  const v = view(h);
  h[0] = 0x45;
  v.setUint16(2, checkUint(20 + o.payload.length, 16, 'IPv4 total length'));
  v.setUint16(4, checkUint(o.id ?? 0, 16, 'IPv4 identification'));
  v.setUint16(6, 0x4000);
  h[8] = checkUint(o.ttl ?? 64, 8, 'time to live');
  h[9] = checkUint(o.protocol, 8, 'protocol');
  h.set(ipv4Bytes(o.sourceIp), 12);
  h.set(ipv4Bytes(o.destinationIp), 16);
  v.setUint16(10, internetChecksum(h));
  return concat([h, o.payload]);
}

/** An Ethernet frame that carries an IPv4 packet between two endpoints. */
export function ipv4Frame(source: Endpoint, destination: Endpoint, protocol: number, payload: Uint8Array, id?: number): Uint8Array {
  return ethernetFrame({
    sourceMac: source.mac ?? macFromIp(source.ip), destinationMac: destination.mac ?? macFromIp(destination.ip), etherType: ETHERTYPE.IPV4,
    payload: ipv4Packet({ sourceIp: source.ip, destinationIp: destination.ip, protocol, payload, id }),
  });
}
