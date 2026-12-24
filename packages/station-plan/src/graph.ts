import type { FindingCode } from './codes';
import { CODES } from './codes';
import { isKind } from './kinds';
import type { Direction, Finding, InternalPath, Json, Link, Model, Port, Severity, StationPlan, SupplyKind, Unit } from './types';

/** One port of one unit. */
export interface PortNode { key: string; unit: Unit; model: Model; port: Port; links: Link[] }

/** A link in the direction its signal takes. */
export interface Flow { link: Link; from: PortNode; to: PortNode }

const SIGNAL = ['IF', 'RF', 'waveguide'];
const CARRIER = [...SIGNAL, '10MHz'];

const classOf = (f: Flow) => f.from.port.signalClass ?? f.link.signalClass ?? f.to.port.signalClass ?? '';
export const isFiber = (n: PortNode) => n.port.signalClass === 'fiber';
export const isReference = (n: PortNode) => n.port.signalClass === '10MHz';
export const isSignal = (n: PortNode) => SIGNAL.includes(n.port.signalClass ?? '');

/** A further port of a transceiver that is stated as an input. It only receives, because another port sends. */
const isReceiveOnly = ({ model, port }: PortNode) => port.direction === 'in' && port.transmitDbm == null
  && model.ports.some((p) => p !== port && (p.transmitDbm != null || (p.signalClass === 'RF' && p.direction !== 'in')));
/** The port of a transceiver that goes to the antenna. It can always send. */
export const isAntennaPort = (n: PortNode): boolean =>
  isKind(n.model.kind, 'transceiver') && (isSignal(n) || n.port.transmitDbm != null) && !isReceiveOnly(n);
/** An antenna port that transmits. It sends its own power, whatever paths lead to or from it. */
export const isTransmitter = (n: PortNode): boolean => isAntennaPort(n) && (n.port.transmitDbm != null || n.port.signalClass === 'RF');

/** The output power that a path states itself, and the field that holds it. */
export function ownPower(p: InternalPath): { dbm: number; field: 'saturationDbm' | 'ratedOutputDbm' | 'p1dbDbm' } | null {
  for (const field of ['saturationDbm', 'ratedOutputDbm', 'p1dbDbm'] as const) if (p[field] !== null) return { dbm: p[field], field };
  return null;
}
/** A path of an amplifier with a path the other way between the same two ports. It is judged by its own values only. */
export const isTwoWay = (model: Model, p: InternalPath): boolean =>
  isKind(model.kind, 'amplifier') && model.paths.some((q) => !q.carries && q.from === p.to && q.to === p.from);
/** Whether a path of an amplifier can give power. One of two ways does not when it states a gain of zero or less and no output power. */
export const amplifies = (model: Model, p: InternalPath): boolean =>
  isKind(model.kind, 'amplifier') && (!isTwoWay(model, p) || p.gainDb === null || p.gainDb.max > 0 || ownPower(p) !== null);
/**
 * The direction that signals take at a port. A transceiver sends and receives whatever its port says. What an analyzer
 * puts out is too weak to harm, and power must be followed into it, so it counts as an input.
 */
export function flowDirection(n: PortNode): Direction | null {
  if (isAntennaPort(n)) return 'bidirectional';
  return isKind(n.model.kind, 'analyzer') && isSignal(n) ? 'in' : n.port.direction;
}
/** The field that holds what a port sends. */
export const sentField = (n: PortNode) => isAntennaPort(n) ? 'transmitDbm' : 'levelDbm';

/** The plan with its references resolved. Links with an unknown end are left out. */
export class Graph {
  readonly nodes = new Map<string, PortNode>();
  readonly units: { unit: Unit; model: Model; nodes: PortNode[] }[] = [];
  /** Links whose direction can be told. Two outputs or two inputs give no flow. */
  readonly flows: Flow[] = [];
  readonly joints: Flow[] = [];
  private readonly into = new Map<string, Flow[]>();
  private readonly signalFlows = new Set<Flow>();
  private readonly idleSpares: Set<Unit>;

  constructor(plan: StationPlan) {
    for (const unit of plan.units) {
      const model = Object.hasOwn(plan.models, unit.model) ? plan.models[unit.model]! : undefined;
      if (!model) continue;
      const nodes = model.ports.map((port): PortNode => ({ key: `${unit.id}:${port.id}`, unit, model, port, links: [] }));
      for (const n of nodes) this.nodes.set(n.key, n);
      this.units.push({ unit, model, nodes });
    }
    const sends = this.units.some((u) => isKind(u.model.kind, 'transceiver'));
    for (const link of plan.links) {
      const from = this.nodes.get(`${link.from.unit}:${link.from.port}`), to = this.nodes.get(`${link.to.unit}:${link.to.port}`);
      from?.links.push(link);
      if (to && to !== from) to.links.push(link);
      if (!from || !to) continue;
      this.joints.push({ link, from, to });
      const [a, b] = [flowDirection(from), flowDirection(to)];
      const ahead = a !== 'in' && b !== 'out', back = a !== 'out' && b !== 'in';
      // An antenna feed both radiates and receives, unless one of the two ports has only one direction.
      const both = [from, to].some((n) => isKind(n.model.kind, 'feed')) || link.bidirectional

        // With a transceiver, power can arrive at a port without a direction, whichever end of the link is written first.
        || (sends && (a === null || b === null)) || (a === 'bidirectional' && b === 'bidirectional');
      if (ahead) this.addFlow({ link, from, to });
      if (back && (both || !ahead)) this.addFlow({ link, from: to, to: from });
    }
    this.findSignalFlows();
    this.idleSpares = new Set(this.units.filter((u) => u.unit.settings.role === 'spare' && u.nodes.every((n) => !n.links.length)).map((u) => u.unit));
  }

  /** Coax and waveguide always carry a signal. A fiber does when a path of its unit puts one on it, so a network fiber does not. */
  private findSignalFlows(): void {
    for (const f of this.flows) if (CARRIER.includes(classOf(f))) this.signalFlows.add(f);
    const fibers = this.flows.filter((f) => classOf(f) === 'fiber');
    const isLit = (f: Flow) => this.pathsTo(f.from).some(({ from }) => isFiber(from) ? this.flowsInto(from).some((g) => this.signalFlows.has(g)) : isSignal(from));
    for (let before = -1; before !== this.signalFlows.size;) {
      before = this.signalFlows.size;
      for (const f of fibers) if (isLit(f)) this.signalFlows.add(f);
    }
  }

  /** Whether a link carries a signal of the chain or a reference, in this direction. */
  isCarrier(f: Flow): boolean { return this.signalFlows.has(f); }
  /** A spare unit without any link needs nothing. */
  isIdleSpare(unit: Unit): boolean { return this.idleSpares.has(unit); }

  private addFlow(f: Flow): void {
    this.flows.push(f);
    this.into.set(f.to.key, [...this.into.get(f.to.key) ?? [], f]);
  }

  node(unit: string, port: string): PortNode | undefined { return this.nodes.get(`${unit}:${port}`); }
  flowsInto(n: PortNode): Flow[] { return this.into.get(n.key) ?? []; }
  /** The flows of signals into a port, in an order that does not depend on the plan. */
  carriersInto(n: PortNode): Flow[] {
    return this.flowsInto(n).filter((f) => this.isCarrier(f)).sort((a, b) => compare(a.from.key, b.from.key) || compare(a.link.id, b.link.id));
  }
  /** The signal paths into a port, in an order that does not depend on the model. */
  signalPathsTo(n: PortNode): { path: InternalPath; from: PortNode }[] {
    return this.pathsTo(n).sort((a, b) => compare(a.path.from, b.path.from) || compare(a.path.position ?? '', b.path.position ?? ''));
  }
  /** The ports at the other end of the links of a port. */
  partners(n: PortNode): PortNode[] {
    return this.joints.flatMap((j) => j.from === n ? [j.to] : j.to === n ? [j.from] : []);
  }
  /**
   * Whether a port sends something of its own. A port without an internal path does. A bidirectional port that only
   * takes a signal into the unit does not, so that nothing is sent back to where it came from.
   */
  isSource(n: PortNode): boolean {
    return isKind(n.model.kind, 'feed') || isTransmitter(n) || !n.model.paths.some((p) => p.carries === null && (p.to === n.port.id || p.from === n.port.id));
  }
  /** Internal paths into a port, for a signal or for one kind of supply. */
  pathsTo(n: PortNode, carries?: SupplyKind): { path: InternalPath; from: PortNode }[] {
    return n.model.paths
      .filter((p) => p.to === n.port.id && (carries === undefined ? p.carries === null : p.carries?.includes(carries)))
      .flatMap((path) => { const from = this.node(n.unit.id, path.from); return from ? [{ path, from }] : []; });
  }
}

/** Removes the dust of floating point sums from reported numbers. */
function tidy(v: Json): Json {
  if (typeof v === 'number') return Math.round(v * 1e6) / 1e6;
  if (Array.isArray(v)) return v.map(tidy);
  return v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, tidy(x)])) : v;
}

export const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const SEVERITIES: Severity[] = ['error', 'warning', 'info'];
const ORDER = Object.keys(CODES);

export class Report {
  private readonly found = new Map<string, Finding<FindingCode>>();
  private readonly unknowns = new Map<string, { node: PortNode; missing: string; link?: Link; neededAt: Set<string> }>();

  add(code: FindingCode, severity: Severity, nodes: PortNode[], links: Link[], values: Record<string, Json> = {}, units: string[] = []): void {
    const f: Finding<FindingCode> = {
      code, severity,
      units: [...new Set([...units, ...nodes.map((n) => n.unit.id)])],
      ports: [...new Set(nodes.map((n) => n.key))],
      links: [...new Set(links.map((l) => l.id))],
      values: tidy(values) as Record<string, Json>,
    };
    this.found.set(JSON.stringify(f), f);
  }

  /** One finding for each port and missing value, however many checks need it. */
  unknown(node: PortNode, missing: string, link?: Link, neededAt?: PortNode): void {
    const key = JSON.stringify([node.key, missing, link?.id]);
    const entry = this.unknowns.get(key) ?? { node, missing, link, neededAt: new Set<string>() };
    if (neededAt && neededAt !== node) entry.neededAt.add(neededAt.key);
    this.unknowns.set(key, entry);
  }

  /** Ports with a finding of one of these codes. */
  portsWith(codes: FindingCode[], severities: Severity[] = ['error']): Set<string> {
    return new Set([...this.found.values()].filter((f) => severities.includes(f.severity) && codes.includes(f.code)).flatMap((f) => f.ports));
  }

  list(): Finding<FindingCode>[] {
    for (const u of this.unknowns.values()) {
      const neededAt = [...u.neededAt].sort(compare);
      this.add('value-unknown', 'info', [u.node], u.link ? [u.link] : [], { missing: u.missing, ...(neededAt.length > 0 && { neededAt }) });
    }
    this.unknowns.clear();
    const key = (f: Finding) => [f.ports.join('\n'), f.units.join('\n'), f.links.join('\n'), JSON.stringify(f.values)];
    return [...this.found.values()].sort((a, b) => {
      const [x, y] = [key(a), key(b)];
      return SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || ORDER.indexOf(a.code) - ORDER.indexOf(b.code)
        || compare(x[0]!, y[0]!) || compare(x[1]!, y[1]!) || compare(x[2]!, y[2]!) || compare(x[3]!, y[3]!);
    });
  }
}
