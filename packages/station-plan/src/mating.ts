import { connectorsMate, isGenderless, nameGivesGender, usualCableGender } from './connectors';
import type { Flow, Graph, PortNode, Report } from './graph';
import type { Port, RequiredLink, SignalClass } from './types';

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
    // The two ports go together, but the link is not for what either of them carries.
    else if (link.signalClass !== null && from.port.signalClass !== null && to.port.signalClass !== null && !ends.some((n) => takes(n.port, link.signalClass!))) {
      report.add('signal-class-mismatch', 'error', ends, [link], { fromClass: from.port.signalClass, toClass: to.port.signalClass, linkClass: link.signalClass });
    }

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
    if (mate === false || nameGivesGender(a.connector) || [a.connector, b.connector].some(isGenderless) || [from, to].some((n) => isGuide(n) || WITHOUT_GENDER.includes(n.port.signalClass ?? ''))) return;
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
    if (isGuide(n) || nameGivesGender(cable) || isGenderless(cable) || WITHOUT_GENDER.includes(n.port.signalClass ?? '')) continue;
    const gender = link.genders[end] ?? usualCableGender(cable);
    if (n.port.gender === null) report.unknown(n, 'gender');
    if (gender === null) report.unknown(n, 'cableGender', link);
    if (gender !== null && gender === n.port.gender) {
      report.add('gender-mismatch', 'error', [from, to], [link], { at: n.key, genders: [n.port.gender, gender], cableGenderBasis: link.genders[end] === null ? 'assumed' : 'stated' });
    }
  }
}

/** Links that the plan says must be there. A name that does not exist has its own finding. */
export function checkRequiredLinks(graph: Graph, required: RequiredLink[], report: Report): void {
  for (const r of required) {
    const from = graph.node(r.from.unit, r.from.port), to = graph.node(r.to.unit, r.to.port);
    if (!from || !to || graph.joints.some((j) => (j.from === from && j.to === to) || (j.from === to && j.to === from))) continue;
    report.add('required-link-missing', 'error', [from, to], [], { reason: r.reason });
  }
}

/** Ports that need a link and have none, that have too many links, or that have one although the plan lists them as open. */
export function checkPorts(graph: Graph, listedOpen: Set<string>, report: Report): void {
  for (const n of graph.nodes.values()) {
    if (n.links.length && listedOpen.has(n.key)) report.add('open-port-linked', 'warning', [n], n.links);
    if (n.links.length === 0 && !graph.isIdleSpare(n.unit) && (n.port.required || n.unit.requiredPorts.includes(n.port.id))) report.add('required-port-open', 'error', [n], []);
    if (n.links.length > 1 && !n.port.multipleLinks) {
      report.add('port-used-twice', 'error', [n], n.links, { links: n.links.length }, [n.unit.id, ...graph.partners(n).map((p) => p.unit.id)]);
    }
  }
}
