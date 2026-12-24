import { isReference, type Graph, type PortNode, type Report } from './graph';
import { isKind } from './kinds';
import type { Link, SupplyKind } from './types';

const role = (n: PortNode, kind: SupplyKind) => kind === 'dc' ? n.port.dc?.role : n.port.ref10MHz;

/**
 * Ports inside the unit that pass a supply on to this port. Without a path that says so, a port that needs the supply
 * is taken as the origin of what the unit gives. Without any, the port makes the supply itself.
 */
export function feedingPorts(graph: Graph, n: PortNode, kind: SupplyKind): PortNode[] {
  const own = kind === '10MHz' && isReference(n) ? graph.pathsTo(n).map((p) => p.from).filter(isReference) : [];
  const stated = [...graph.pathsTo(n, kind).map((p) => p.from), ...own];
  return stated.length ? stated : portsOf(graph, n).filter((p) => p !== n && role(p, kind) === 'needs');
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
  unknown: Unknown[];
}

const dead = (ends: PortNode[]): Trace => ({ state: 'dead', ends, volts: [], unknown: [] });

/** One origin is enough. Without one, an unknown value on the way keeps the answer open. */
function best(traces: Trace[]): Trace {
  const live = traces.filter((t) => t.state === 'live');
  const state = live.length ? 'live' : traces.some((t) => t.state === 'unknown') ? 'unknown' : 'dead';
  return {
    state, ends: traces.flatMap((t) => t.ends),
    volts: (live.length ? live : traces).flatMap((t) => t.volts), unknown: state === 'unknown' ? traces.flatMap((t) => t.unknown) : [],
  };
}

/** The supply that the links of a port bring to it. */
function arriving(graph: Graph, n: PortNode, kind: SupplyKind, seen: Set<PortNode>): Trace {
  const t = best(graph.partners(n).map((p) => leaving(graph, p, kind, seen)));
  return t.state === 'dead' && !t.ends.length ? dead([n]) : t;
}

/** The supply that a port puts on its links. */
function leaving(graph: Graph, n: PortNode, kind: SupplyKind, seen: Set<PortNode> = new Set()): Trace {
  if (seen.has(n)) return dead([n]);
  seen.add(n);
  const own = kind === 'dc' && n.port.dc?.volts != null ? [n] : [];
  const supplies = role(n, kind) === 'supplies';
  // A DC feed that is switched off has another role, whatever path leads to it.
  const stated = kind !== 'dc' && (!isReference(n) || n.port.direction !== 'in');
  const feeding = supplies || stated ? feedingPorts(graph, n, kind) : [];
  if (feeding.length) {
    const t = best(feeding.map((f) => arriving(graph, f, kind, seen)));
    return own.length ? { ...t, volts: own } : t;
  }
  if (supplies) {
    if (isKind(n.model.kind, 'passive')) return dead([n]);
    // An input for a reference without a role may or may not have to be fed.
    const inputs = kind === '10MHz' ? portsOf(graph, n).filter((p) => isReference(p) && p.port.direction === 'in' && p.port.ref10MHz === null) : [];
    return { state: inputs.length ? 'unknown' : 'live', ends: [], volts: kind === 'dc' ? [n] : [], unknown: inputs.map((node) => ({ node, missing: 'ref10MHz' })) };
  }
  if (kind === '10MHz') {
    return n.port.ref10MHz === null && isReference(n) && n.port.direction !== 'in' ? { state: 'unknown', ends: [], volts: [], unknown: [{ node: n, missing: 'ref10MHz' }] } : dead([]);
  }
  const { passes, unknown, stated: hasPath } = dcPaths(graph, n);
  const through = passes.map((p) => role(p, kind) === 'supplies' ? leaving(graph, p, kind, seen) : arriving(graph, p, kind, seen));
  const open = unknown.filter((p) => p.port.dc === null).map((node): Unknown => ({ node, missing: 'paths.dc' }));
  if (n.port.dc === null && !open.length && (!hasPath || graph.pathsTo(n, kind).length)) open.push({ node: n, missing: 'dc' });
  if (open.length) through.push({ state: 'unknown', ends: [], volts: [], unknown: open });
  return through.length ? best(through) : dead([]);
}

/** DC supply and 10 MHz reference: they reach the ports that need them, and no others. */
export function checkSupplies(graph: Graph, report: Report): void {
  const explained = report.portsWith(['required-port-open']);
  for (const n of graph.nodes.values()) {
    for (const kind of ['dc', '10MHz'] as const) {
      if (role(n, kind) !== 'needs' || explained.has(n.key)) continue;
      const partners = graph.partners(n);
      // A link to a name that does not exist has its own finding.
      if (n.links.length && !partners.length) continue;
      const t = arriving(graph, n, kind, new Set());
      for (const u of t.unknown) report.unknown(u.node, u.missing, undefined, n);
      if (t.state === 'dead') {
        report.add(kind === 'dc' ? 'dc-supply-missing' : 'reference-missing', 'error', [n, ...t.ends], n.links, {}, [n.unit.id, ...partners.map((p) => p.unit.id)]);
      } else if (kind === 'dc') checkVoltage(n, t.volts, report);
    }
    if (n.port.dc?.role === 'supplies' && n.links.length) checkFeed(graph, n, report);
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
    // A port that is a feed itself is followed on its own.
    for (const p of passes) if (p.port.dc?.role !== 'supplies' && !leaves.includes(p)) leaves.push(p);
    return passes.length + supplied.length + unknown.length > 0;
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

function checkVoltage(n: PortNode, suppliers: PortNode[], report: Report): void {
  const { minV, maxV } = n.port.dc!;
  if (minV === null) report.unknown(n, 'dc.minV');
  if (maxV === null) report.unknown(n, 'dc.maxV');
  for (const p of new Set(suppliers)) {
    const volts = p.port.dc!.volts;
    if (volts === null) report.unknown(p, 'dc.volts', undefined, n);
    else if ((minV !== null && volts < minV) || (maxV !== null && volts > maxV)) {
      report.add('dc-voltage-mismatch', 'error', [n, p], n.links, { volts, minV, maxV });
    }
  }
}
