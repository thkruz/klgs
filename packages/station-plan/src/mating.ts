import { connectorsMate, nameGivesGender, usualCableGender } from './connectors';
import type { Flow, Graph, PortNode, Report } from './graph';
import type { Port, SignalClass } from './types';

const WITHOUT_GENDER = ['waveguide', 'air', 'ground'];
const COAX = ['IF', 'RF', '10MHz'];

const takes = (a: Port, signal: SignalClass) => a.signalClass === signal || a.acceptsAlso.includes(signal);

/** True for a signal at RF that goes into a port for the intermediate frequency. */
export function isRfIntoIf(from: Port, to: Port): boolean {
  return (from.signalClass === 'RF' || from.signalClass === 'waveguide') && to.signalClass === 'IF' && !takes(to, from.signalClass);
}

/** The two classes when they do not go together. IF against RF is left to the order and frequency checks. */
export function classConflict({ link, from, to }: Flow): [string, string] | null {
  const a = from.port.signalClass ?? link.signalClass, b = to.port.signalClass ?? link.signalClass;
  if (a === null || b === null || takes(from.port, b) || takes(to.port, a) || a === b) return null;
  return [a, b].every((c) => c === 'IF' || c === 'RF') ? null : [a, b];
}

/** Connector, gender, signal class, direction and impedance of every link. */
export function checkMating(graph: Graph, report: Report): void {
  for (const joint of graph.joints) {
    const { link, from, to } = joint;
    const ends = [from, to];
    for (const n of ends) {
      if (n.port.signalClass === null) report.unknown(n, 'signalClass');
      if (n.port.direction === null) report.unknown(n, 'direction');
    }

    const conflict = classConflict(joint);
    if (conflict) report.add('signal-class-mismatch', 'error', ends, [link], { fromClass: conflict[0], toClass: conflict[1] });

    if (from.port.direction === to.port.direction) {
      if (from.port.direction === 'out') report.add('output-to-output', 'error', ends, [link]);
      if (from.port.direction === 'in') report.add('input-to-input', 'error', ends, [link]);
    }

    const [x, y] = [from.port.impedanceOhm, to.port.impedanceOhm];
    if (x !== null && y !== null) {
      if (x !== y) report.add('impedance-mismatch', 'error', ends, [link], { fromOhm: x, toOhm: y });
    } else for (const n of ends) {
      if (n.port.impedanceOhm === null && n.port.signalClass !== 'waveguide' && COAX.includes(n.port.signalClass ?? link.signalClass ?? '')) report.unknown(n, 'impedanceOhm');
    }

    checkConnectors(joint, report);
  }
}

function checkConnectors({ link, from, to }: Flow, report: Report): void {
  const isGuide = (n: PortNode) => (n.port.signalClass ?? link.signalClass) === 'waveguide';
  if (link.cable === 'direct') {
    const [a, b] = [from.port, to.port];
    for (const n of [from, to]) if (n.port.connector === null) report.unknown(n, 'connector');
    if (a.connector === null || b.connector === null) return;
    const mate = connectorsMate(a.connector, b.connector);
    if (mate === false) report.add('connector-mismatch', 'error', [from, to], [link], { connectors: [a.connector, b.connector] });
    // Two names that are not standard ones may still be a pair.
    if (mate === null) report.unknown(from, 'connectorsMate', link, to);
    if (mate === false || nameGivesGender(a.connector) || [from, to].some((n) => isGuide(n) || WITHOUT_GENDER.includes(n.port.signalClass ?? ''))) return;
    for (const n of [from, to]) if (n.port.gender === null) report.unknown(n, 'gender');
    if (a.gender !== null && a.gender === b.gender) report.add('gender-mismatch', 'error', [from, to], [link], { genders: [a.gender, b.gender] });
    return;
  }

  if (isGuide(from) !== isGuide(to) && from.port.connector !== null && to.port.connector !== null && (link.connectors.from === null || link.connectors.to === null)) {
    report.add('connector-mismatch', 'error', [from, to], [link], { connectors: [from.port.connector, to.port.connector] });
    return;
  }
  for (const [n, end] of [[from, 'from'], [to, 'to']] as const) {
    const cable = link.connectors[end];
    if (n.port.connector === null) { report.unknown(n, 'connector'); continue; }
    if (cable === null) { report.unknown(n, 'cableConnector', link); continue; }
    const mate = connectorsMate(n.port.connector, cable);
    if (mate === false) { report.add('connector-mismatch', 'error', [from, to], [link], { at: n.key, connectors: [n.port.connector, cable] }); continue; }
    if (mate === null) { report.unknown(n, 'connectorsMate', link); continue; }
    if (isGuide(n) || nameGivesGender(cable) || WITHOUT_GENDER.includes(n.port.signalClass ?? '')) continue;
    const gender = link.genders[end] ?? usualCableGender(cable);
    if (n.port.gender === null) report.unknown(n, 'gender');
    if (gender === null) report.unknown(n, 'cableGender', link);
    if (gender !== null && gender === n.port.gender) {
      report.add('gender-mismatch', 'error', [from, to], [link], { at: n.key, genders: [n.port.gender, gender], cableGenderBasis: link.genders[end] === null ? 'assumed' : 'stated' });
    }
  }
}

/** Ports that need a link and have none, or that have too many links. */
export function checkPorts(graph: Graph, report: Report): void {
  for (const n of graph.nodes.values()) {
    if (n.links.length === 0 && (n.port.required || n.unit.requiredPorts.includes(n.port.id))) report.add('required-port-open', 'error', [n], []);
    if (n.links.length > 1 && !n.port.multipleLinks) {
      report.add('port-used-twice', 'error', [n], n.links, { links: n.links.length }, [n.unit.id, ...graph.partners(n).map((p) => p.unit.id)]);
    }
  }
}
