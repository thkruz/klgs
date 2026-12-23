import { checkUint, concat, view } from './bytes';
import { transportChecksum } from './checksum';
import { ipv4Frame, PROTOCOL } from './ipv4';
import type { Endpoint } from './ipv4';

export const TCP_FLAG = { FIN: 1, SYN: 2, RST: 4, PSH: 8, ACK: 16 } as const;

export interface TcpOptions {
  source: Endpoint;
  destination: Endpoint;
  seq: number;
  ack: number;
  /** Sum of TCP_FLAG values. */
  flags: number;
  /** Default 64240. */
  window?: number;
  /** Adds the maximum segment size option. Only valid on a SYN. */
  mss?: number;
  payload?: Uint8Array;
  ipId?: number;
}

/** A TCP header and payload. */
export function tcpSegment(o: TcpOptions): Uint8Array {
  const header = new Uint8Array(o.mss === undefined ? 20 : 24);
  const v = view(header);
  v.setUint16(0, checkUint(o.source.port, 16, 'port'));
  v.setUint16(2, checkUint(o.destination.port, 16, 'port'));
  v.setUint32(4, checkUint(o.seq, 32, 'sequence number'));
  v.setUint32(8, checkUint(o.ack, 32, 'acknowledgment number'));
  header[12] = (header.length / 4) << 4;
  header[13] = checkUint(o.flags, 8, 'TCP flags');
  v.setUint16(14, checkUint(o.window ?? 64240, 16, 'TCP window'));
  if (o.mss !== undefined) {
    v.setUint16(20, 0x0204);
    v.setUint16(22, checkUint(o.mss, 16, 'maximum segment size'));
  }
  const segment = concat([header, o.payload ?? new Uint8Array(0)]);
  view(segment).setUint16(16, transportChecksum(o.source.ip, o.destination.ip, PROTOCOL.TCP, segment));
  return segment;
}

/** A complete Ethernet frame with one TCP segment. */
export const tcpFrame = (o: TcpOptions): Uint8Array => ipv4Frame(o.source, o.destination, PROTOCOL.TCP, tcpSegment(o), o.ipId);
