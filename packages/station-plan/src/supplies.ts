import { isReference, type Graph, type PortNode, type Report } from './graph';
import { isKind } from './kinds';
import type { Link, SupplyKind } from './types';

const role = (n: PortNode, kind: SupplyKind) => kind === 'dc' ? n.port.dc?.role : n.port.ref10MHz;

/**
 * Ports inside the unit that pass a supply on to this port. Without a path that says so, what a port supplies is taken
 * to come from the port of the unit that needs the same supply. Without any, the port makes the supply itself.
 */
export function feedingPorts(graph: Graph, n: PortNode, kind: SupplyKind): PortNode[] {
  const own = kind === '10MHz' && isReference(n) ? graph.pathsTo(n).map((p) => p.from).filter(isReference) : [];
  const stated = [...graph.pathsTo(n, kind).map((p) => p.from), ...own];
  return stated.length || role(n, kind) !== 'supplies' ? stated : portsOf(graph, n).filter((p) => p !== n && role(p, kind) === 'needs');
}

const portsOf = (graph: Graph, n: PortNode) => n.model.ports.map((p) => graph.node(n.unit.id, p.id)!);

/**
 * The ports that DC on a port reaches inside the unit, in both directions and through more than one path. A switch is in
 * one position at a time. `unknown` names the ports with a path that does not say what it does with DC.
 */
function dcPaths(graph: Graph, n: PortNode): { passes: PortNode[]; unknown: PortNode[]; stated: boolean } {
  const passes = new Set<PortNode>(), unknown = new Set<PortNode>(), seen = new Set<string>();
  const follow = (at: PortNode, position: string | null) => {
    if (seen.has(`${position} ${at.key}`)) return;
    seen.add(`${position} ${at.key}`);
    for (const p of at.model.paths) {
      if (p.carries || (p.from !== at.port.id && p.to !== at.port.id) || (position && p.position && p.position !== position)) continue;
      if (p.dc === null) unknown.add(at);
      if (p.dc !== 'passes') continue;
      const next = graph.node(at.unit.id, p.from === at.port.id ? p.to : p.from);
      if (!next) continue;
      if (next !== n) passes.add(next);
      follow(next, position ?? p.position);
    }
  };
  follow(n, null);
  return { passes: [...passes], unknown: [...unknown], stated: n.model.paths.some((p) => !p.carries && (p.from === n.port.id || p.to === n.port.id)) };
}

interface Unknown { node: PortNode; missing: string }

/** What a trace of a supply back to its origin finds. */
interface Trace {
  state: 'live' | 'unknown' | 'dead';
  /** Ports where the supply ends without an origin. */
  ends: PortNode[];
  /** Ports that give the voltage. */
  volts: PortNode[];
  /** What is not known on the ways that stay open, also beside one that is live. */
  unknown: Unknown[];
  /** The supplies and fuses on the way that state a current. */
  limits: Limit[];
}

/** The most current that a supply gives or a fuse carries, at the port where it puts it out. */
interface Limit {
  node: PortNode;
  limit: 'supply' | 'fuse';
  amps: number;
  /** The other end of the fuse, which tells two fuses at one port apart. */
  from?: PortNode;
  /** True when another way avoids it. */
  avoidable?: boolean;
}
const limitKey = (l: Limit) => JSON.stringify([l.node.key, l.limit, l.amps, l.from?.key]);

/** The limits of the ways in use, each once. One that is not on every possible way can be avoided. */
function joined(ways: Trace[], possible: Trace[]): Limit[] {
  const every = (key: string) => possible.every((t) => t.limits.some((l) => !l.avoidable && limitKey(l) === key));
  const all = new Map(ways.flatMap((t) => t.limits).map((l) => [limitKey(l), l]));
  return [...all].map(([key, l]) => ({ ...l, avoidable: !every(key) }));
}

const dead = (ends: PortNode[]): Trace => ({ state: 'dead', ends, volts: [], unknown: [], limits: [] });

function supplyLimit(n: PortNode, kind: SupplyKind): Limit[] {
  const amps = kind === 'dc' ? n.port.dc?.amps : null;
  return amps == null ? [] : [{ node: n, limit: 'supply', amps }];
}

/** Adds the fuses of the paths from one port of a unit to another. */
function fused(graph: Graph, from: PortNode, to: PortNode, kind: SupplyKind, t: Trace): Trace {
  if (kind !== 'dc' || t.state === 'dead') return t;
  const fuses = graph.pathsTo(to, kind).flatMap(({ path, from: f }): Limit[] => f === from && path.fuseA != null ? [{ node: to, limit: 'fuse', amps: path.fuseA, from }] : []);
  return fuses.length ? { ...t, limits: [...t.limits, ...fuses] } : t;
}

/** One origin is enough. Without one, an unknown value on the way keeps the answer open. */
function best(traces: Trace[]): Trace {
  const live = traces.filter((t) => t.state === 'live');
  const possible = traces.filter((t) => t.state !== 'dead');
  const state = live.length ? 'live' : traces.some((t) => t.state === 'unknown') ? 'unknown' : 'dead';
  return {
    state, ends: traces.flatMap((t) => t.ends),
    volts: (live.length ? live : traces).flatMap((t) => t.volts), unknown: possible.flatMap((t) => t.unknown),
    // A supply from two sources counts in full against each, because nothing says how they share it.
    limits: joined(live.length ? live : possible, possible),
  };
}

/** The ports on the way so far, and how many have been followed in all. */
interface Way { seen: Set<PortNode>; visits: number }
const newWay = (): Way => ({ seen: new Set(), visits: 0 });
/** After this many, a port is followed only once, so that a mesh cannot take for ever. */
const MAX_VISITS = 5000;

/** The supply that the links of a port bring to it. */
function arriving(graph: Graph, n: PortNode, kind: SupplyKind, way: Way): Trace {
  const t = best(graph.partners(n).map((p) => leaving(graph, p, kind, way)));
  return t.state === 'dead' && !t.ends.length ? dead([n]) : t;
}

/** The supply that a port puts on its links. A port is followed once on each way, which ends rings. */
function leaving(graph: Graph, n: PortNode, kind: SupplyKind, way: Way = newWay()): Trace {
  if (way.seen.has(n)) return dead([n]);
  way.seen.add(n);
  const t = origin(graph, n, kind, way);
  if (way.visits++ < MAX_VISITS) way.seen.delete(n);
  return t;
}

function origin(graph: Graph, n: PortNode, kind: SupplyKind, way: Way): Trace {
  const own = kind === 'dc' && n.port.dc?.volts != null ? [n] : [];
  const supplies = role(n, kind) === 'supplies';
  // A DC feed that is switched off has another role, whatever path leads to it. An input for a reference gives none.
  const canGive = kind === '10MHz' && n.port.ref10MHz !== 'none' && (!isReference(n) || n.port.direction !== 'in');
  const feeding = supplies || canGive ? feedingPorts(graph, n, kind) : [];
  if (feeding.length) {
    // A converter makes its own voltage. The current that its input states is all it takes, so its load is not added there.
    const converts = own.length > 0 && !graph.pathsTo(n, kind).length;
    const t = best(feeding.map((f) => {
      const input = fused(graph, f, n, kind, arriving(graph, f, kind, way));
      return converts && f.port.dc?.amps != null ? { ...input, limits: [] } : input;
    }));
    return { ...t, limits: [...t.limits, ...supplyLimit(n, kind)], ...(own.length > 0 && { volts: own }) };
  }
  if (supplies) {
    if (isKind(n.model.kind, 'passive')) return dead([n]);
    // An input for a reference without a role may or may not have to be fed.
    const inputs = kind === '10MHz' ? portsOf(graph, n).filter((p) => isReference(p) && p.port.direction === 'in' && p.port.ref10MHz === null) : [];
    return { state: inputs.length ? 'unknown' : 'live', ends: [], volts: kind === 'dc' ? [n] : [], unknown: inputs.map((node) => ({ node, missing: 'ref10MHz' })), limits: supplyLimit(n, kind) };
  }
  if (kind === '10MHz') {
    return n.port.ref10MHz === null && canGive ? { ...dead([]), state: 'unknown', unknown: [{ node: n, missing: 'ref10MHz' }] } : dead([]);
  }
  const { passes, unknown, stated: hasPath } = dcPaths(graph, n);
  const through = passes.map((p) => role(p, kind) === 'supplies' ? leaving(graph, p, kind, way) : arriving(graph, p, kind, way));
  const open = unknown.filter((p) => p.port.dc === null).map((node): Unknown => ({ node, missing: 'paths.dc' }));
  // An active unit can put DC on a port whatever its signal paths do with it.
  if (n.port.dc === null && !open.length && (!hasPath || !isKind(n.model.kind, 'passive') || graph.pathsTo(n, kind).length)) open.push({ node: n, missing: 'dc' });
  if (open.length) through.push({ ...dead([]), state: 'unknown', unknown: open });
  return through.length ? best(through) : dead([]);
}

/** DC supply and 10 MHz reference: they reach the ports that need them, and no others. */
export function checkSupplies(graph: Graph, report: Report): void {
  const explained = report.portsWith(['required-port-open']);
  const missing: Record<SupplyKind, Missing[]> = { dc: [], '10MHz': [] };
  const draws = new Map<string, Draw>();
  for (const n of graph.nodes.values()) {
    for (const kind of ['dc', '10MHz'] as const) {
      if (role(n, kind) !== 'needs' || explained.has(n.key) || graph.isIdleSpare(n.unit)) continue;
      const partners = graph.partners(n);
      // A link to a name that does not exist has its own finding.
      if (n.links.length && !partners.length) continue;
      const t = arriving(graph, n, kind, newWay());
      if (t.state === 'unknown') for (const u of t.unknown) report.unknown(u.node, u.missing, undefined, n);
      for (const limit of t.limits) {
        const k = limitKey(limit);
        const draw = draws.get(k) ?? { ...limit, consumers: new Map<PortNode, boolean>(), unknown: [] };
        draws.set(k, draw);
        draw.consumers.set(n, draw.consumers.get(n) || !limit.avoidable);
        if (limit.avoidable) draw.unknown.push(...t.unknown);
      }
      if (t.state === 'dead') missing[kind].push({ node: n, ends: [...new Set(t.ends)] });
      else if (kind === 'dc') checkVoltage(n, t.volts, report);
    }
    if (n.port.dc?.role === 'supplies' && n.links.length) checkFeed(graph, n, report);
  }
  for (const draw of draws.values()) checkCurrent(draw, report);
  reportMissing(graph, 'dc-supply-missing', missing.dc, report);
  reportMissing(graph, 'reference-missing', missing['10MHz'], report);
}

/** A limit, the ports that take their current through it, and what is not known on the ways that avoid it. */
type Draw = Limit & { consumers: Map<PortNode, boolean>; unknown: Unknown[] };

/**
 * All consumers are added up, as if they took their most at the same time. Nothing says how two ways share
 * a current, so it is an error only when the consumers without another way are over the limit.
 */
function checkCurrent({ node, limit, amps, consumers, unknown }: Draw, report: Report): void {
  let total = 0, certain = 0;
  const counted: PortNode[] = [];
  for (const [c, only] of consumers) {
    const takes = c.port.dc!.amps;
    if (takes != null) { total += takes; certain += only ? takes : 0; counted.push(c); }
    // A port that only passes the supply on takes nothing of its own.
    else if (!c.model.paths.some((p) => p.from === c.port.id && p.carries?.includes('dc'))) report.unknown(c, 'dc.amps', undefined, node);
  }
  // The margin keeps the dust of floating point sums out.
  if (total <= amps + 1e-9) return;
  const isCertain = certain > amps + 1e-9;
  if (!isCertain) for (const u of unknown) report.unknown(u.node, u.missing, undefined, node);
  report.add('dc-over-current', isCertain ? 'error' : 'warning', [node, ...counted], counted.flatMap((c) => c.links), { limit, limitA: amps, totalA: total });
}

/** A port that gets no supply, and the ports where the supply ends. */
interface Missing { node: PortNode; ends: PortNode[] }

/** One finding for each cause, with the ports that lose their supply for it. */
function reportMissing(graph: Graph, code: 'dc-supply-missing' | 'reference-missing', missing: Missing[], report: Report): void {
  const causes = new Map<string, { ends: PortNode[]; needing: PortNode[] }>();
  const isCause = (n: PortNode) => missing.some((m) => m.node === n && m.ends.includes(n));
  const note = (ends: PortNode[], node: PortNode) => {
    const k = ends.map((e) => e.key).sort().join('\n');
    const cause = causes.get(k) ?? { ends, needing: [] };
    if (!ends.includes(node)) cause.needing.push(node);
    causes.set(k, cause);
  };
  for (const { node, ends } of missing) {
    if (ends.includes(node)) note([node], node);
    // Ends that are reported themselves are causes of their own.
    else if (ends.every(isCause)) for (const e of ends) note([e], node);
    else note(ends, node);
  }
  for (const { ends, needing } of causes.values()) {
    const neededAt = needing.map((n) => n.key).sort();
    const ports = [...ends, ...neededAt.map((k) => graph.nodes.get(k)!)];
    report.add(code, 'error', ports, ports.flatMap((n) => n.links), neededAt.length ? { neededAt } : {}, [...ports, ...ends.flatMap((n) => graph.partners(n))].map((n) => n.unit.id));
  }
}

/** Follows a DC feed that is on along its line, to the ports that take it, need it or must not get it. */
function checkFeed(graph: Graph, feed: PortNode, report: Report): void {
  const supply = leaving(graph, feed, 'dc');
  // A feed is off only when the unit gets it from another port and nothing arrives there.
  if (supply.state === 'dead' && feedingPorts(graph, feed, 'dc').length) return;
  const volts = supply.volts[0]?.port.dc?.volts ?? feed.port.dc!.volts;
  const reached = new Set([feed]), links = new Set<Link>();
  let loaded = false, wrong = false;

  const leaves = [feed];
  /** DC on a port goes on inside the unit. */
  const goOn = (n: PortNode) => {
    const { passes, unknown } = dcPaths(graph, n);
    for (const p of unknown) if (p === feed || p.port.dc === null) report.unknown(p, 'paths.dc', undefined, p === feed ? undefined : feed);
    const supplied = n.model.paths.filter((p) => p.from === n.port.id && p.carries?.includes('dc')).flatMap((p) => graph.node(n.unit.id, p.to) ?? []);
    for (const p of supplied) if (p.port.dc === null) report.unknown(p, 'dc', undefined, feed);
    // A port that supplies others is a load for what comes in here.
    if (supplied.some((p) => p.links.length && (p.port.dc?.role === 'supplies' || (p.port.dc === null && graph.partners(p).some((q) => q.port.dc?.role === 'needs'))))) loaded = true;
    // A port that is a feed itself is followed on its own.
    for (const p of passes) if (p.port.dc?.role !== 'supplies' && !leaves.includes(p)) leaves.push(p);
    return passes.length + unknown.length > 0;
  };
  goOn(feed);
  for (const from of leaves) {
    for (const j of graph.joints) {
      const n = j.from === from ? j.to : j.to === from ? j.from : null;
      if (!n) continue;
      links.add(j.link);
      if (reached.has(n)) continue;
      reached.add(n);
      const dc = n.port.dc;
      // Two supplies against each other are as wrong as a port that takes no DC. That finding needs only one of the two.
      if (dc?.role === 'supplies') {
        wrong = true;
        if (feed.key < n.key || (leaving(graph, n, 'dc').state === 'dead')) report.add('dc-into-port', 'error', [n, feed], [j.link], { volts, role: dc.role });
        continue;
      }
      if (dc?.role === 'forbidden') { wrong = true; report.add('dc-into-port', 'error', [n, feed], [j.link], { volts, role: dc.role }); }
      if (dc?.role === 'needs') loaded = true;
      // A path that blocks DC does not say that the port takes it without harm.
      const answered = goOn(n);
      if (dc === null && !answered) report.unknown(n, 'dc', undefined, feed);
    }
  }
  if (!loaded && !wrong) report.add('dc-feed-without-load', 'warning', [...reached], [...links], { volts });
}

/** Whether a voltage is outside a range. An end of the range that is not known leaves that side open. */
export const isOutside = (volts: number, minV: number | null, maxV: number | null): boolean => (minV !== null && volts < minV) || (maxV !== null && volts > maxV);

function checkVoltage(n: PortNode, suppliers: PortNode[], report: Report): void {
  const { minV, maxV } = n.port.dc!;
  if (minV === null) report.unknown(n, 'dc.minV');
  if (maxV === null) report.unknown(n, 'dc.maxV');
  for (const p of new Set(suppliers)) {
    const volts = p.port.dc!.volts;
    if (volts === null) report.unknown(p, 'dc.volts', undefined, n);
    else if (isOutside(volts, minV, maxV)) {
      report.add('dc-voltage-mismatch', 'error', [n, p], n.links, { volts, minV, maxV });
    }
  }
}
