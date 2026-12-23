import { BROADCAST_MAC, ipv4Bytes, macBytes, macFromIp } from './addresses';
import { concat } from './bytes';
import { ETHERTYPE, ethernetFrame } from './ethernet';

export interface ArpOptions { senderIp: string; targetIp: string; senderMac?: string; targetMac?: string }

function arpBody(operation: 1 | 2, o: ArpOptions, senderMac: string, targetMac: string): Uint8Array {
  return concat([
    Uint8Array.of(0, 1, 8, 0, 6, 4, 0, operation),
    macBytes(senderMac), ipv4Bytes(o.senderIp), macBytes(targetMac), ipv4Bytes(o.targetIp),
  ]);
}

/** A broadcast frame that asks which MAC address has `targetIp`. */
export function arpRequest(o: Omit<ArpOptions, 'targetMac'>): Uint8Array {
  const sourceMac = o.senderMac ?? macFromIp(o.senderIp);
  return ethernetFrame({ sourceMac, destinationMac: BROADCAST_MAC, etherType: ETHERTYPE.ARP, payload: arpBody(1, o, sourceMac, '00:00:00:00:00:00') });
}

/** The answer: `senderIp` is at the sender's MAC address. */
export function arpReply(o: ArpOptions): Uint8Array {
  const sourceMac = o.senderMac ?? macFromIp(o.senderIp);
  const destinationMac = o.targetMac ?? macFromIp(o.targetIp);
  return ethernetFrame({ sourceMac, destinationMac, etherType: ETHERTYPE.ARP, payload: arpBody(2, o, sourceMac, destinationMac) });
}
