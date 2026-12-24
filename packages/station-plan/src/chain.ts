import type { FindingCode } from './codes';
import { isSignal, type Graph, type PortNode, type Report } from './graph';
import { isKind, isKnownKind } from './kinds';
import { sendsOwn } from './signals';
import { feedingPorts } from './supplies';
import type { InternalPath, Json, Link, Severity, StationPlan, Unit } from './types';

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

/** The ways of the signals. `without` takes away internal paths. */
function signalChain(graph: Graph, without: (unit: Unit, path: InternalPath) => boolean = () => false): Chain {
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
  for (const f of graph.flows.filter((f) => graph.isCarrier(f))) join(key(f.from, 'out'), key(f.to, 'in'));
  for (const n of graph.nodes.values()) for (const { from, path } of graph.pathsTo(n)) if (!without(n.unit, path)) join(key(from, 'in'), key(n, 'out'));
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
    inputs: graph.units.filter((u) => !isKind(u.model.kind, 'modem') && !isKind(u.model.kind, 'passive') && !isKind(u.model.kind, 'analyzer')).flatMap((u) => linked(u.nodes, 'in')),
    feeds: graph.units.filter((u) => isKind(u.model.kind, 'feed')).flatMap((u) => u.nodes),
  };
}

/** A break that one of these codes already explains is not reported again. */
const BREAKS: FindingCode[] = ['unknown-end', 'required-port-open', 'signal-class-mismatch', 'output-to-output', 'input-to-input', 'port-used-twice', 'chain-order'];

/** Every transmitter reaches the feed, the feed reaches every receiver, and every input of an active unit gets a signal. */
export function checkPaths(graph: Graph, declaredOpen: Set<string>, report: Report): void {
  const { forward, back, key, port } = signalChain(graph);
  const { modems, transmitters, receivers, inputs, feeds } = chainEnds(graph);
  const explained = report.portsWith(BREAKS);
  const missing = (from: PortNode[], seen: Set<string>, values: Record<string, Json>, severity: Severity = 'error') => {
    // A spare can be on a test load, so its open signal path is no error. It is still named.
    const found = from.every((n) => n.unit.settings.role === 'spare') ? 'warning' : severity;
    if (![...seen].some((k) => explained.has(port(k)))) report.add('no-path', found, from, [], values);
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

  const sources = new Set([...graph.nodes.values()].filter((n) => sendsOwn(graph, n)).map((n) => key(n, 'out')));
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
  // A transceiver takes the place of a modem.
  if (signalUnits.length && !modems.length && !signalUnits.some((u) => isKind(u.model.kind, 'transceiver'))) report.add('value-unknown', 'info', [], [], { missing: 'modem' });
}

/**
 * Transmitters and receivers that are cut off by the positions that the switches are set to. That is legal, for example
 * for a test into a load, so it is information. The other checks try every position.
 */
export function checkSwitches(graph: Graph, report: Report): void {
  const switches = graph.units.filter(({ unit, model }) => typeof unit.settings.position === 'string' && model.paths.some((p) => p.position === unit.settings.position)).map((u) => u.unit);
  if (!switches.length) return;
  const { transmitters, receivers, feeds } = chainEnds(graph);
  /** The modem ports with a way to or from the feed while these switches are in their position. */
  const connected = (set: Unit[]): Set<PortNode> => {
    const { forward, back, key } = signalChain(graph, (unit, p) => set.includes(unit) && p.position !== null && p.position !== unit.settings.position);
    const sent = reach(back, feeds.map((n) => key(n, 'in'))), received = reach(forward, feeds.map((n) => key(n, 'out')));
    return new Set([...transmitters.flat().filter((n) => sent.has(key(n, 'out'))), ...receivers.filter((n) => received.has(key(n, 'in')))]);
  };
  const left = connected(switches);
  const alone = switches.map((unit) => ({ unit, left: connected([unit]) }));
  const groups = new Map<string, { by: Unit[]; ports: PortNode[] }>();
  const note = (by: Unit[], n: PortNode) => {
    const k = by.map((u) => u.id).join(SPLIT);
    groups.set(k, { by, ports: [...groups.get(k)?.ports ?? [], n] });
  };
  for (const n of connected([])) {
    if (left.has(n)) continue;
    const by = alone.filter((a) => !a.left.has(n)).map((a) => a.unit);
    for (const unit of by) note([unit], n);
    // Without one that does it alone, the switches do it together.
    if (!by.length) note(switches, n);
  }
  for (const { by, ports } of groups.values()) {
    report.add('switch-cuts-off', 'info', ports, [], { positions: Object.fromEntries(by.map((u) => [u.id, u.settings.position!])) }, by.map((u) => u.id));
  }
}

/** Ports without a link that the plan does not declare open, unless another finding says so already. */
export function checkOpenPorts(graph: Graph, declaredOpen: Set<string>, report: Report): void {
  const { back, key } = signalChain(graph);
  const explained = report.portsWith(['required-port-open', 'no-path', 'dc-supply-missing', 'reference-missing'], ['error', 'warning']);
  const sources = new Set([...graph.nodes.values()].filter((n) => sendsOwn(graph, n)).map((n) => key(n, 'out')));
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

/** What the plan says about feeds and redundancy, against its links. Names that do not exist are reported elsewhere. */
export function checkFeeds(plan: StationPlan, graph: Graph, report: Report): void {
  const units = new Set(plan.units.map((u) => u.id));
  const explained = new Set([...report.portsWith(['required-port-open', 'dc-supply-missing', 'reference-missing'])].map((k) => k.slice(0, k.indexOf(':'))));
  for (const f of plan.feeds) {
    const links = plan.links.filter((l) => f.links.includes(l.id));
    if (!links.length || !units.has(f.source)) continue;
    const reached = new Set([f.source]);
    // A supply leaves a unit by an output and enters the next by an input. A port that does not exist is reported elsewhere.
    const directionOf = (e: Link['from']) => graph.nodes.get(`${e.unit}:${e.port}`)?.port.direction;
    const follow = (id: string, a: Link['from'], b: Link['from']) => {
      if (a.unit === id && directionOf(a) !== 'in' && directionOf(b) !== 'out') reached.add(b.unit);
    };
    // The set grows while the loop goes over it.
    for (const id of reached) for (const l of links) { follow(id, l.from, l.to); follow(id, l.to, l.from); }
    const loose = links.filter((l) => !reached.has(l.from.unit) || !reached.has(l.to.unit));
    if (loose.length) report.add('feed-mismatch', 'error', [], loose, { feed: f.id, wrong: 'links' }, [f.source]);
    // A port without its supply is reported already. A link of the same kind that the feed does not list still joins the consumer to it.
    const alike = plan.links.filter((l) => links.some((x) => x.signalClass === l.signalClass));
    const isJoined = (c: string) => reached.has(c) || alike.some((l) => (l.from.unit === c && reached.has(l.to.unit)) || (l.to.unit === c && reached.has(l.from.unit)));
    const missed = f.consumers.filter((c) => units.has(c) && !isJoined(c) && !explained.has(c));
    if (missed.length) report.add('feed-mismatch', 'error', [], [], { feed: f.id, wrong: 'consumers' }, [f.source, ...missed]);
  }
  for (const r of plan.redundancy) if (r.primary === r.backup && units.has(r.primary)) report.add('backup-is-primary', 'error', [], [], { role: r.role }, [r.primary]);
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
  const pairs = plan.redundancy.filter((r) => r.primary !== r.backup && units.includes(r.primary) && units.includes(r.backup));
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
