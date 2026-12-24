import type { Graph, PortNode, Report } from './graph';
import { isOutside } from './supplies';
import type { MainsRole } from './types';

/** The ports of a unit that are inputs or outlets of mains power. */
const mainsPorts = (graph: Graph, n: PortNode, role: MainsRole['role']): PortNode[] =>
  n.model.ports.filter((p) => p.mains?.role === role).map((p) => graph.node(n.unit.id, p.id)!);

/**
 * The ports that give the voltage at a supply input, and those where it is not known. An outlet without a voltage
 * passes on what the inputs of its unit get.
 */
function sources(graph: Graph, input: PortNode): { stated: Set<PortNode>; unknown: Set<PortNode> } {
  const stated = new Set<PortNode>(), unknown = new Set<PortNode>(), seen = new Set<PortNode>();
  const follow = (at: PortNode) => {
    if (seen.has(at)) return;
    seen.add(at);
    for (const p of graph.partners(at)) {
      const inputs = p.port.mains?.role === 'supplies' ? mainsPorts(graph, p, 'needs').filter((i) => i.links.length) : [];
      if (p.port.mains?.volts != null) stated.add(p);
      else if (inputs.length) inputs.forEach(follow);
      else unknown.add(p);
    }
  };
  follow(input);
  return { stated, unknown };
}

/** What the units behind some outlets take. */
interface Load {
  total: number;
  /** The part of units that have no other source, so that it is on these outlets for certain. */
  certain: number;
  counted: PortNode[];
  /** Supply inputs of units whose power is not known. */
  unknown: PortNode[];
}

function loadBehind(graph: Graph, outlets: PortNode[]): Load {
  const reached = new Map<string, Set<PortNode>>(), followed = new Set(outlets);
  const queue = [...outlets];
  for (const outlet of queue) {
    for (const p of graph.partners(outlet)) {
      if (p.unit === outlets[0]!.unit || p.port.mains?.role === 'supplies') continue;
      reached.set(p.unit.id, (reached.get(p.unit.id) ?? new Set()).add(p));
      for (const next of mainsPorts(graph, p, 'supplies')) if (!followed.has(next)) { followed.add(next); queue.push(next); }
    }
  }

  // A unit is certain when everything on its inputs comes from these outlets, directly or through certain units.
  const certain = new Set<string>(), sure = new Set(outlets);
  let size = -1;
  while (size !== certain.size) {
    size = certain.size;
    for (const [unit, inputs] of reached) {
      const [first] = inputs;
      const all = [...inputs, ...mainsPorts(graph, first!, 'needs').filter((i) => i.links.length)];
      if (!all.every((i) => graph.partners(i).every((p) => sure.has(p)))) continue;
      certain.add(unit);
      for (const outlet of mainsPorts(graph, first!, 'supplies')) sure.add(outlet);
    }
  }

  const load: Load = { total: 0, certain: 0, counted: [], unknown: [] };
  for (const [unit, inputs] of reached) {
    const [first] = inputs;
    // Two inputs on the same UPS share one load, so it counts once. What an input elsewhere takes is not on this UPS.
    const stated = [...inputs].flatMap((i) => i.port.mains?.watts ?? []);
    // A unit that passes power on takes nothing of its own unless the plan says so.
    if (!mainsPorts(graph, first!, 'supplies').length) load.unknown.push(...[...inputs].filter((i) => i.port.mains?.watts == null));
    if (!stated.length) continue;
    const watts = Math.max(...stated);
    load.total += watts;
    if (certain.has(unit)) load.certain += watts;
    load.counted.push(...inputs);
  }
  return load;
}

/** The load of each UPS against its stated rating, as a whole and at each outlet that states one. */
function checkUps(graph: Graph, report: Report): void {
  for (const { nodes, model } of graph.units) {
    if (model.kind !== 'ups') continue;
    const outlets = nodes.filter((n) => n.port.mains?.role === 'supplies' && n.links.length);
    if (!outlets.length) continue;
    const inputs = nodes.filter((n) => n.port.mains?.role === 'needs');
    // The rating of the whole UPS is stated on its mains input, the rating of an outlet on that outlet.
    const whole = inputs.find((n) => n.port.powerRating) ?? inputs[0];
    const rated = [...(whole?.port.powerRating ? [{ at: whole, behind: outlets }] : []), ...outlets.filter((o) => o.port.powerRating).map((o) => ({ at: o, behind: [o] }))];
    for (const o of outlets) if (!whole?.port.powerRating && !o.port.powerRating) report.unknown(whole ?? o, 'powerRating', undefined, whole && o);
    for (const p of loadBehind(graph, outlets).unknown) report.unknown(p, 'mains.watts', undefined, whole ?? outlets[0]);
    for (const { at, behind } of rated) {
      const { watts, kind, seconds } = at.port.powerRating!;
      // A peak rating says nothing about what can be drawn all the time.
      if (watts === null || kind === 'peak') { report.unknown(at, 'powerRating.watts'); continue; }
      if (kind === 'not-stated') report.unknown(at, 'powerRating.kind');
      if (kind === 'time-limited' && seconds == null) report.unknown(at, 'powerRating.seconds');
      const load = loadBehind(graph, behind);
      // The margin keeps the dust of floating point sums out.
      if (load.total <= watts + 1e-9) {
        // The loads of a UPS stay on.
        if (kind === 'time-limited' && seconds != null && load.total > 0) report.add('rating-time-limited', 'warning', [at], [], { seconds, ratingW: watts, loadW: load.total });
        continue;
      }
      report.add('ups-over-load', load.certain > watts + 1e-9 ? 'error' : 'warning', [at, ...load.counted], load.counted.flatMap((n) => n.links), { ratingW: watts, loadW: load.total });
    }
  }
}

/** Mains power: each supply input gets a voltage that it takes, and no UPS carries more than its rating. */
export function checkMains(graph: Graph, report: Report): void {
  checkUps(graph, report);
  for (const n of graph.nodes.values()) {
    if (n.port.mains?.role !== 'needs' || !graph.partners(n).length) continue;
    const { minV, maxV } = n.port.mains;
    const { stated, unknown } = sources(graph, n);
    if (minV === null) report.unknown(n, 'mains.minV');
    if (maxV === null) report.unknown(n, 'mains.maxV');
    for (const p of unknown) report.unknown(p, 'mains.volts', undefined, n);
    // Strips that feed only each other lead to no source at all.
    if (!stated.size && !unknown.size) for (const p of graph.partners(n)) report.unknown(p, 'mains.volts', undefined, n);
    for (const p of stated) {
      const volts = p.port.mains!.volts!;
      if (isOutside(volts, minV, maxV)) report.add('mains-voltage-mismatch', 'error', [n, p], n.links, { volts, minV, maxV });
    }
  }
}
