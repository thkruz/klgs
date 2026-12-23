import { ETHERTYPE, ethernetFrame, ipv4Packet, macFromIp, PROTOCOL, tcpSegment, udpSegment } from '@klgs/packet-capture';

interface Ip { from: string; to: string; fromPort: number; toPort: number; id: number; ttl: number; data: Uint8Array }
export interface UdpPacket extends Ip { kind: 'udp' }
export interface TcpPacket extends Ip { kind: 'tcp'; seq: number; ack: number; flags: number }
export type Packet = UdpPacket | TcpPacket;

/** Largest TCP payload in one Ethernet frame. */
export const MSS = 1460;
export const MAX_DATAGRAM = 1472;

const FLAG_SYN = 2;

/** The packet as it looks on the wire between two stations of one local network. */
export function frameOf(p: Packet, sourceIp: string, destinationIp: string): Uint8Array {
  const source = { ip: p.from, port: p.fromPort }, destination = { ip: p.to, port: p.toPort };
  const payload = p.kind === 'udp'
    ? udpSegment({ source, destination, payload: p.data })
    : tcpSegment({ source, destination, seq: p.seq, ack: p.ack, flags: p.flags, mss: p.flags & FLAG_SYN ? MSS : undefined, payload: p.data });
  return ethernetFrame({
    sourceMac: macFromIp(sourceIp), destinationMac: macFromIp(destinationIp), etherType: ETHERTYPE.IPV4,
    payload: ipv4Packet({ sourceIp: p.from, destinationIp: p.to, protocol: p.kind === 'udp' ? PROTOCOL.UDP : PROTOCOL.TCP, payload, id: p.id, ttl: p.ttl }),
  });
}
