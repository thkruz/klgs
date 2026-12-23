/** The four bytes of a dotted IPv4 address. */
export function ipv4Bytes(ip: string): Uint8Array {
  const parts = ip.split('.');
  if (parts.length !== 4 || !parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255)) throw new RangeError(`not an IPv4 address: ${ip}`);
  return Uint8Array.from(parts, Number);
}

export const ipv4Text = (b: Uint8Array): string => Array.from(b.subarray(0, 4)).join('.');

/** The six bytes of a MAC address written as 02:00:c0:00:02:01. */
export function macBytes(mac: string): Uint8Array {
  if (!/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i.test(mac)) throw new RangeError(`not a MAC address: ${mac}`);
  return Uint8Array.from(mac.split(':'), (h) => parseInt(h, 16));
}

export const macText = (b: Uint8Array): string => Array.from(b.subarray(0, 6), (v) => v.toString(16).padStart(2, '0')).join(':');

/** A locally administered unicast MAC address, 02:00 followed by the IPv4 address. Different addresses never collide. */
export const macFromIp = (ip: string): string => macText(Uint8Array.of(2, 0, ...ipv4Bytes(ip)));

export const BROADCAST_MAC = 'ff:ff:ff:ff:ff:ff';
