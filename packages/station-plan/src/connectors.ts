import type { Gender } from './types';

/** SMA, 3.5 mm and 2.92 mm connectors mate with each other. An SMA plug can wear out a precision socket: its pin is made less exactly. */
const SMA_FAMILY = ['SMA', '3.5 mm', '2.92 mm'];
const COAX = /^(N|F|UHF|RP-SMA|SMA|SMB|SMC|BNC|TNC|MCX|MMCX|7\/16 DIN|4\.3-10|2\.92 mm|3\.5 mm)$/;
const STANDARD = /^(D-sub-\d+|RJ-\d+|(WR|CPR)-\d+|USB type .+|DisplayPort|HDMI|HSSI connector|SFP cage|LC|SC|IEC C\d+|M\d+|power pole|banana|binding post|barrel 5\.5x2\.[15]|audio (2\.5|3\.5|6\.35) mm|BS 1363 (plug|socket))$/;
/** Two alike go together, so there is no plug and no socket. */
export const isGenderless = (name: string): boolean => name.trim() === 'power pole';
/** A banana plug also goes into a binding post. */
const isBananaPair = (x: string, y: string) => [x, y].sort().join() === 'banana,binding post';

/** Mains couplers have two parts with a number each: the inlet, and the connectors that go into it. */
const IEC: Record<string, number[]> = { 6: [5], 8: [7], 14: [13, 15], 16: [15], 18: [13, 15, 17], 20: [19, 21], 22: [21] };
const iec = (name: string) => /^IEC C(\d+)$/.exec(name)?.[1];
/** The UK mains plug and socket of BS 1363. */
const isBs1363 = (name: string) => /^BS 1363 (plug|socket)$/.test(name);
/** The name says whether the part is a plug or a socket: by the number of an IEC coupler, or in words. */
export const nameGivesGender = (name: string): boolean => iec(plain(name)) !== undefined || isBs1363(plain(name));

/** One name for each connector. Flanges of one size mate whatever their face: flat (F), grooved (G) or not said. */
const plain = (name: string) => name.trim().replace(/^(WR|CPR)-?(\d+)[FG]?$/, '$1-$2').replace(/^(IEC C\d+|BS 1363 (?:plug|socket))\b.*$/, '$1');

/** Whether this is a name of a connector that the check knows. */
export const isKnownConnector = (name: string): boolean => [COAX, STANDARD].some((names) => names.test(plain(name)));

/** True or false when it is certain, null when the names do not settle it. */
export function connectorsMate(a: string, b: string): boolean | null {
  const [x, y] = [plain(a), plain(b)];
  const [i, j] = [iec(x), iec(y)];
  if (i !== undefined && j !== undefined) {
    if (IEC[i]?.includes(Number(j)) || IEC[j]?.includes(Number(i))) return true;
    const known = (n: string) => n in IEC || Object.values(IEC).flat().includes(Number(n));
    return known(i) && known(j) ? false : null;
  }
  // A plug goes into a socket, and into nothing else.
  if (isBs1363(x) && isBs1363(y)) return x !== y;
  // Two posts take only a wire or a plug.
  if (x === 'binding post' && y === x) return false;
  if (x === y || (SMA_FAMILY.includes(x) && SMA_FAMILY.includes(y)) || isBananaPair(x, y)) return true;
  // A WR name is only the size of the guide. It does not say which flange is on it.
  if (x.replace(/^(WR|CPR)/, '') === y.replace(/^(WR|CPR)/, '')) return null;
  const known = (n: string) => COAX.test(n) || STANDARD.test(n);
  return known(x) && known(y) ? false : null;
}

/** Cables of these types end in plugs unless the plan says otherwise. */
export function usualCableGender(connector: string): Gender | null {
  return COAX.test(connector) || /^(RJ-\d+|USB type .+|DisplayPort|HDMI|banana|barrel 5\.5x2\.[15]|audio (2\.5|3\.5|6\.35) mm)$/.test(connector) ? 'male' : null;
}
