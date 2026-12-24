import type { FindingCode } from './codes';
import { isCarrier, isSignal, type Graph, type PortNode, type Report } from './graph';
import { isKind, isKnownKind } from './kinds';
import { feedingPorts } from './supplies';
import type { Json, Severity, StationPlan } from './types';

/** Port keys with the side of the port: `in` for what arrives by a link, `out` for what leaves by one. */
type Edges = Map<string, string[]>;

function reach(edges: Edges, from: string[], without?: string): Set<string> {
  const removed = (k: string) => without !== undefined && unitOf(k) === without;
  const seen = new Set(from.filter((k) => !removed(k)));
  for (const k of seen) for (const next of edges.get(k) ?? []) if (!removed(next)) seen.add(next);
  return seen;
}

const SPLIT = '\n';
const unitOf = (k: string) => k.slice(0, k.indexOf(SPLIT));

interface Chain { forward: Edges; back: Edges; key: (n: PortNode, side: 'in' | 'out') => string; port: (k: string) => string }

function signalChain(graph: Graph): Chain {
  const forward: Edges = new Map(), back: Edges = new Map();
  const names = new Map<string, string>();
  const key = (n: PortNode, side: string) => {
    const k = [n.unit.id, n.port.id, side].join(SPLIT);
    names.set(k, n.key);
    return k;
  };
  const join = (a: string, b: string) => {
    forward.set(a, [...forward.get(a) ?? [], b]);
    back.set(b, [...back.get(b) ?? [], a]);
  };
  for (const f of graph.flows.filter(isCarrier)) join(key(f.from, 'out'), key(f.to, 'in'));
  for (const n of graph.nodes.values()) for (const { from } of graph.pathsTo(n)) join(key(from, 'in'), key(n, 'out'));
  return { forward, back, key, port: (k) => names.get(k)! };
}

/** The ports where the transmit and receive chains start and end. */
function chainEnds(graph: Graph) {
  const modems = graph.units.filter((u) => isKind(u.model.kind, 'modem'));
  const linked = (nodes: PortNode[], direction: string) => nodes.filter((n) => isSignal(n) && n.links.length && n.port.direction === direction);
  return {
    modems,
    transmitters: modems.map((u) => linked(u.nodes, 'out')).filter((l) => l.length),
    receivers: modems.flatMap((u) => linked(u.nodes, 'in')),
    /** Linked inputs of the other units that do something with a signal. */
    inputs: graph.units.filter((u) => !isKind(u.model.kind, 'modem') && !isKind(u.model.kind, 'passive')).flatMap((u) => linked(u.nodes, 'in')),
    feeds: graph.units.filter((u) => isKind(u.model.kind, 'feed')).flatMap((u) => u.nodes),
  };
}

/** A passive part without a path to a port gives nothing there, so it is not a source. */
const sends = (graph: Graph, n: PortNode) => n.port.direction !== 'in' && graph.isSource(n) && !isKind(n.model.kind, 'passive') || isKind(n.model.kind, 'feed');

/** A break that one of these codes already explains is not reported again. */
const BREAKS: FindingCode[] = ['unknown-end', 'required-port-open', 'signal-class-mismatch', 'output-to-output', 'input-to-input', 'port-used-twice', 'chain-order'];

/** Every transmitter reaches the feed, the feed reaches every receiver, and every input of an active unit gets a signal. */
export function checkPaths(graph: Graph, declaredOpen: Set<string>, report: Report): void {
  const { forward, back, key, port } = signalChain(graph);
  const { modems, transmitters, receivers, inputs, feeds } = chainEnds(graph);
  const explained = report.portsWith(BREAKS);
  const missing = (from: PortNode[], seen: Set<string>, values: Record<string, Json>, severity: Severity = 'error') => {
    if (![...seen].some((k) => explained.has(port(k)))) report.add('no-path', severity, from, [], values);
  };
  /** An input where a signal is used up, such as that of an analyzer or a load. */
  const sinks = new Set(graph.units.filter((u) => !isKind(u.model.kind, 'passive') || u.model.kind === 'load')
    .flatMap((u) => u.nodes).filter((n) => !n.model.paths.some((p) => p.carries === null && p.from === n.port.id)).map((n) => key(n, 'in')));

  for (const ports of transmitters) {
    const ways = ports.map((n) => ({ n, seen: reach(forward, [key(n, 'out')]) }));
    const transmits = (seen: Set<string>) => feeds.some((f) => seen.has(key(f, 'in')));
    const works = ways.some((w) => transmits(w.seen));
    for (const { n, seen } of ways) {
      // Next to an output that transmits, a second one can be a monitor for test equipment.
      if (!transmits(seen) && !(works && [...seen].some((k) => sinks.has(k)))) missing([n], seen, { from: 'transmitter', to: 'antenna-feed' });
    }
  }
  for (const n of receivers) {
    const seen = reach(back, [key(n, 'in')]);
    if (!feeds.some((f) => seen.has(key(f, 'out')))) missing([n], seen, { from: 'antenna-feed', to: 'receiver' });
  }

  const sources = new Set([...graph.nodes.values()].filter((n) => sends(graph, n)).map((n) => key(n, 'out')));
  const silent = inputs.map((n) => ({ n, at: key(n, 'in'), seen: reach(back, [key(n, 'in')]) })).filter((i) => ![...i.seen].some((k) => sources.has(k)));
  const wrongLink = report.portsWith(['dc-into-port']);
  for (const i of silent) {
    // A supply line on a signal input is one mistake, not two.
    if (wrongLink.has(i.n.key)) continue;
    // Only the first input after the break is reported.
    if (!silent.some((o) => i.seen.has(o.at) && !o.seen.has(i.at))) missing([i.n], i.seen, { from: 'source', to: 'input' });
  }

  for (const u of modems) {
    const ports = u.nodes.filter(isSignal);
    if (u.unit.settings.role === 'spare') continue;
    const linked = ports.some((n) => n.links.length);
    // A modem that only transmits or only receives can be right, so its unlinked side is a warning.
    for (const side of linked ? (['out', 'in'] as const).map((d) => ports.filter((n) => n.port.direction === d)) : [ports]) {
      const open = side.filter((n) => !declaredOpen.has(n.key));
      if (!open.length || side.some((n) => n.links.length)) continue;
      missing(open, new Set(open.map((n) => key(n, 'in'))), { from: 'modem', to: 'antenna-feed' }, linked ? 'warning' : 'error');
    }
  }

  const signalUnits = graph.units.filter((u) => u.nodes.some((n) => isSignal(n) && n.links.length));
  for (const u of signalUnits) {
    if (u.model.kind === null) report.add('value-unknown', 'info', [], [], { missing: 'kind' }, [u.unit.id]);
    // A name that the check does not know can hide what the unit is, for example an amplifier.
    else if (!isKnownKind(u.model.kind)) report.add('value-unknown', 'warning', [], [], { missing: 'kind', kind: u.model.kind }, [u.unit.id]);
  }
  if (signalUnits.length && !modems.length) report.add('value-unknown', 'info', [], [], { missing: 'modem' });
}

/** Ports without a link that the plan does not declare open, unless another finding says so already. */
export function checkOpenPorts(graph: Graph, declaredOpen: Set<string>, report: Report): void {
  const { back, key } = signalChain(graph);
  const explained = report.portsWith(['required-port-open', 'no-path', 'dc-supply-missing', 'reference-missing'], ['error', 'warning']);
  const sources = new Set([...graph.nodes.values()].filter((n) => sends(graph, n)).map((n) => key(n, 'out')));
  for (const n of graph.nodes.values()) {
    if (n.links.length || declaredOpen.has(n.key) || explained.has(n.key)) continue;
    const { signalClass, direction } = n.port;
    const radiates = (signalClass === 'RF' || signalClass === 'waveguide') && direction !== null && direction !== 'in' && [...reach(back, [key(n, 'out')])].some((k) => sources.has(k));
    report.add('port-open', radiates ? 'warning' : 'info', [n], [], { carriesSignal: radiates });
  }
}

/** Units that supply other units: power and 10 MHz by class, DC and 10 MHz also by the roles of the ports. */
function supplyChains(graph: Graph): Map<string, Edges> {
  const chains = new Map<string, Edges>(['power', '10MHz', 'dc'].map((k) => [k, new Map()]));
  const join = (kind: string, from: string, to: string) => {
    const back = chains.get(kind)!;
    if (from !== to) back.set(to + SPLIT, [...back.get(to + SPLIT) ?? [], from + SPLIT]);
  };
  for (const f of graph.flows) {
    const signal = f.link.signalClass ?? f.from.port.signalClass;
    if (signal === 'power' || signal === '10MHz') join(signal, f.from.unit.id, f.to.unit.id);
  }
  for (const n of graph.nodes.values()) {
    for (const p of graph.partners(n)) {
      if (n.port.dc?.role === 'needs' && p.port.dc?.role === 'supplies') join('dc', p.unit.id, n.unit.id);
      if (n.port.ref10MHz === 'needs' && p.port.ref10MHz === 'supplies') join('10MHz', p.unit.id, n.unit.id);
    }
    for (const kind of ['dc', '10MHz'] as const) for (const f of feedingPorts(graph, n, kind)) for (const p of graph.partners(f)) join(kind, p.unit.id, n.unit.id);
  }
  return chains;
}

/** Units whose loss takes away both a primary unit and its backup, by signal or by supply. */
export function checkRedundancy(plan: StationPlan, graph: Graph, report: Report): void {
  const { forward, back, key } = signalChain(graph);
  const { transmitters, receivers, feeds } = chainEnds(graph);
  const ends: [string[], string[]][] = [
    [transmitters.flat().map((n) => key(n, 'out')), feeds.map((n) => key(n, 'in'))],
    [feeds.map((n) => key(n, 'out')), receivers.map((n) => key(n, 'in'))],
  ];
  const units = graph.units.map((u) => u.unit.id);
  const chains = supplyChains(graph);

  /** For each kind of chain, the units on it when one unit is taken away. */
  const working = (without?: string): Map<string, Set<string>> => {
    const on = new Map<string, Set<string>>();
    ends.forEach(([from, to], i) => {
      const after = reach(back, to, without);
      on.set(i ? 'receive' : 'transmit', new Set([...reach(forward, from, without)].filter((k) => after.has(k)).map(unitOf)));
    });
    for (const [kind, supplies] of chains) {
      const roots = [...new Set([...supplies.values()].flat())].filter((k) => !supplies.has(k));
      const onward: Edges = new Map();
      for (const [to, from] of supplies) for (const f of from) onward.set(f, [...onward.get(f) ?? [], to]);
      const fed = reach(onward, roots, without);
      on.set(kind, new Set([...supplies.keys()].filter((k) => fed.has(k)).map(unitOf)));
    }
    return on;
  };
  const pairs = plan.redundancy.filter((r) => units.includes(r.primary) && units.includes(r.backup));
  if (!pairs.length) return;
  const whole = working();

  for (const x of units) {
    const left = working(x);
    const lost = pairs.flatMap((r) => {
      if (x === r.primary || x === r.backup) return [];
      const through = [...whole].filter(([kind, on]) => [r.primary, r.backup].every((u) => on.has(u) && !left.get(kind)!.has(u))).map(([kind]) => kind);
      return through.length ? [{ ...r, through }] : [];
    });
    if (!lost.length) continue;
    const members = new Set(lost.flatMap((r) => [r.primary, r.backup]));
    const links = graph.joints.filter((j) => (j.from.unit.id === x && members.has(j.to.unit.id)) || (j.to.unit.id === x && members.has(j.from.unit.id)));
    const feeds = plan.feeds.filter((f) => f.source === x).map((f) => f.id);
    report.add('shared-single-point', 'info', [], links.map((j) => j.link), {
      roles: lost.map((r) => ({ role: r.role, through: r.through })), ...(feeds.length > 0 && { feeds }),
    }, [x, ...members]);
  }
}
