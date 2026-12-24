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

/** Mains power: each supply input gets a voltage that it takes. */
export function checkMains(graph: Graph, report: Report): void {
  for (const n of graph.nodes.values()) {
    if (n.port.mains?.role !== 'needs' || !graph.partners(n).length) continue;
    const { minV, maxV } = n.port.mains;
    const { stated, unknown } = sources(graph, n);
    if (minV === null) report.unknown(n, 'mains.minV');
    if (maxV === null) report.unknown(n, 'mains.maxV');
    for (const p of unknown) report.unknown(p, 'mains.volts', undefined, n);
    for (const p of stated) {
      const volts = p.port.mains!.volts!;
      if (isOutside(volts, minV, maxV)) report.add('mains-voltage-mismatch', 'error', [n, p], n.links, { volts, minV, maxV });
    }
  }
}
