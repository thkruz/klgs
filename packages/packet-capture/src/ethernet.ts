import { macBytes } from './addresses';
import { checkUint, concat } from './bytes';

export const ETHERTYPE = { IPV4: 0x0800, ARP: 0x0806 } as const;

export interface EthernetOptions { sourceMac: string; destinationMac: string; etherType: number; payload: Uint8Array }

/** An Ethernet II frame as a sending host captures it: no padding to 60 bytes and no frame check sequence. */
export function ethernetFrame(o: EthernetOptions): Uint8Array {
  const type = checkUint(o.etherType, 16, 'EtherType');
  return concat([macBytes(o.destinationMac), macBytes(o.sourceMac), Uint8Array.of(type >> 8, type & 0xff), o.payload]);
}
