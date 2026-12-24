import type { Gender } from './types';

const COAX = /^(N|F|SMA|SMB|SMC|BNC|TNC|MCX|MMCX|7\/16 DIN|4\.3-10|2\.92 mm)$/;
const STANDARD = /^(D-sub-\d+|RJ-\d+|WR-?\d+|UG-\d+.*|USB type .+|DisplayPort|HDMI|HSSI connector|SFP cage|LC|SC|IEC C\d+.*|M\d+)$/;

/** Flanges of one size mate whatever their face: flat (F), grooved (G) or not said. */
const plain = (name: string) => name.trim().replace(/^(CPR-?\d+)[FG]$/, '$1');

/** True or false when it is certain, null when a name is not a standard one and the pair cannot be judged. */
export function connectorsMate(a: string, b: string): boolean | null {
  const [x, y] = [plain(a), plain(b)];
  if (x === y) return true;
  const known = (n: string) => COAX.test(n) || STANDARD.test(n) || /^CPR-?\d+$/.test(n);
  return known(x) && known(y) ? false : null;
}

/** Cables of these types end in plugs unless the plan says otherwise. */
export function usualCableGender(connector: string): Gender | null {
  return COAX.test(connector) || /^(RJ-\d+|USB type .+|DisplayPort|HDMI)$/.test(connector) ? 'male' : null;
}
