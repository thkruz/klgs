import { isKnownConnector } from './connectors';
import type { Graph, Report } from './graph';
import type { SignalClass } from './types';

/** A cable that is made: the connector at each end and the signals it carries. */
export interface Assembly {
  ends: readonly [string, string];
  signals: readonly SignalClass[];
  /** A public page that shows such a cable, or `assumed` when no page is named for it. */
  source: string;
}

const pairs = (signals: readonly SignalClass[], ...ends: [string, string][]): Assembly[] => ends.map((e) => ({ ends: e, signals, source: 'assumed' }));
const made = (source: string, signals: readonly SignalClass[], a: string, b: string): Assembly => ({ ends: [a, b], signals, source });

const COAX: SignalClass[] = ['IF', 'RF', '10MHz'];
const WIRING: SignalClass[] = ['power'];

/**
 * The cables that the check knows. An end has the name of the connector that it joins, so a mains cord is named by
 * the outlet or inlet at each end. `listName` says which names are taken as one.
 */
export const ASSEMBLIES: readonly Assembly[] = [
  made('https://www.pasternack.com/sma-male-n-male-rg223u-cable-assembly-pe3w04539-p.aspx', COAX, 'SMA', 'N'),
  made('https://www.pasternack.com/n-male-n-male-rg58cu-cable-assembly-pe3441-p.aspx', COAX, 'N', 'N'),
  made('https://www.pasternack.com/uhf-male-to-n-male-cable-using-rg58-pe3w16161-p.aspx', COAX, 'UHF', 'N'),
  made('https://www.pasternack.com/uhf-male-to-uhf-male-cable-using-rg58-pe3015-p.aspx', COAX, 'UHF', 'UHF'),
  ...pairs(COAX, ['SMA', 'SMA'], ['SMA', 'BNC'], ['SMA', 'TNC'], ['SMA', 'MCX'], ['SMA', 'MMCX'], ['SMA', 'UHF'], ['SMA', 'F'], ['SMA', 'SMB'],
    ['RP-SMA', 'RP-SMA'], ['RP-SMA', 'N'], ['BNC', 'BNC'], ['BNC', 'N'], ['BNC', 'UHF'], ['N', 'TNC'], ['TNC', 'TNC'], ['F', 'F'], ['7/16 DIN', '7/16 DIN'], ['4.3-10', '4.3-10'], ['7/16 DIN', 'N'], ['4.3-10', 'N']),
  ...pairs(['audio'], ['audio 3.5 mm', 'audio 3.5 mm'], ['audio 6.35 mm', 'audio 6.35 mm'], ['audio 3.5 mm', 'audio 6.35 mm']),

  made('https://www.eaton.com/mx/en-us/skuPage.P007-006.html', ['power'], 'NEMA 5-15', 'IEC C13'),
  made('https://www.powerwerx.com/powerpole-connector-extension-cable', ['power'], 'power pole', 'power pole'),
  ...pairs(['power'], ['NEMA 5-15', 'NEMA 5-15'], ['NEMA 5-20', 'NEMA 5-20'], ['NEMA 5-20', 'NEMA 5-15'], ['IEC C13', 'IEC C14'], ['IEC C19', 'IEC C20'], ['IEC C13', 'IEC C20'],
    ['BS 1363', 'BS 1363'], ['BS 1363', 'IEC C13'], ['Wall outlet', 'IEC C13'], ['Wall outlet', 'DC power'], ['Wall outlet', 'USB type C'],
    ['banana', 'banana'], ['banana', 'power pole'], ['barrel 5.5x2.1', 'barrel 5.5x2.1'], ['barrel 5.5x2.5', 'barrel 5.5x2.5']),
  // Wiring that is installed in a building, and leads that are made up on site.
  ...pairs(WIRING, ['Automatic transfer switch', 'Distribution panel'], ['Distribution panel', 'NEMA 5-20'], ['Distribution panel', 'Wall outlet'],
    ['Distribution panel', 'Locking outlets, 208 V three-phase 30 A'], ['Locking outlets, 208 V three-phase 30 A', 'Terminal box, three phases and ground']),

  // Two bare wire ends at screw terminals.
  ...pairs(['power', 'control'], ['Terminal', 'Terminal']),

  made('https://directmacro.com/cisco-cab-hsi1.html', ['serial'], 'HSSI connector', 'HSSI connector'),
  ...pairs(['serial', 'control'], ['D-sub-9', 'D-sub-9'], ['D-sub-25', 'D-sub-25'], ['D-sub-25', 'D-sub-9'], ['D-sub-9', 'RJ-45']),
  ...pairs(['control'], ['Circular connector, 23 pins', 'Circular connector, 10 pins'], ['Thermostat, normally closed', 'D-sub-25']),
  ...pairs(['network', 'serial', 'control'], ['RJ-45', 'RJ-45']),
  ...pairs(['network'], ['Stacking connector', 'Stacking connector']),
  ...pairs(['fiber'], ['LC', 'LC'], ['LC', 'SC'], ['SC', 'SC'], ['SC/APC', 'SC/APC'], ['LC/APC', 'LC/APC']),
  ...pairs(['usb'], ['USB type A', 'USB type B'], ['USB type A', 'USB type C'], ['USB type C', 'USB type C'], ['USB type A', 'USB Micro-B'], ['USB type C', 'USB Micro-B'],
    // The cable that is fixed to a keyboard or a mouse.
    ['USB type A', 'USB cable']),
  ...pairs(['video'], ['DisplayPort', 'DisplayPort'], ['HDMI', 'HDMI'], ['DisplayPort', 'HDMI']),
];

/**
 * The name that the list uses for a connector. The connectors of the SMA family go on the same cable. A NEMA outlet and
 * its plug are one end, as are a BS 1363 plug and socket.
 */
export function listName(name: string): string {
  const plain = name.trim()
    .replace(/^(?:Fixed cord, )?(NEMA \d+-\d+)[PR]?\b.*$/, '$1')
    .replace(/^(IEC C\d+|BS 1363)\b.*$/, '$1');
  if (plain === '3.5 mm' || plain === '2.92 mm') return 'SMA';
  return plain === 'Wall outlets' ? 'Wall outlet' : plain;
}

const key = (a: string, b: string) => [a, b].sort().join('\n');
const CARRIED = new Map<string, Set<SignalClass>>();
for (const { ends, signals } of ASSEMBLIES) {
  const k = key(...ends);
  CARRIED.set(k, new Set([...CARRIED.get(k) ?? [], ...signals]));
}

const LISTED = new Set(ASSEMBLIES.flatMap((a) => a.ends));
/** A name that neither the list nor the connector names have says nothing about what the cable is. */
const isUnknown = (name: string) => !LISTED.has(listName(name)) && !isKnownConnector(name);

/** Signals that no cable with two plugs is listed for. */
const NOT_LISTED: readonly SignalClass[] = ['waveguide', 'air', 'ground'];

/** Each cable has connectors and a signal that a listed assembly has. */
export function checkAssemblies(graph: Graph, report: Report): void {
  for (const { link, from, to } of graph.joints) {
    const { from: a, to: b } = link.connectors;
    if (link.cable === 'direct' || a === null || b === null || isUnknown(a) || isUnknown(b)) continue;
    const classes = [link.signalClass, from.port.signalClass, to.port.signalClass];
    if (classes.some((c) => c !== null && NOT_LISTED.includes(c))) continue;
    const signal = classes.find((c) => c !== null) ?? null;
    const carried = CARRIED.get(key(listName(a), listName(b)));
    // A signal that is not known has its own finding, so only the connectors are judged then.
    if (!carried || (signal !== null && !carried.has(signal))) report.add('cable-not-listed', 'warning', [from, to], [link], { connectors: [a, b], signalClass: signal });
  }
}
