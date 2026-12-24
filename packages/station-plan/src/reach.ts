import { isAntennaPort, isReturnPath, isTransmitter, type Graph, type PortNode } from './graph';
import { isKind } from './kinds';

/** The units whose power can get somewhere. */
export interface Power { senders: string[]; amplifiers: string[] }

/**
 * A walk back to where power comes from. It uses no levels, so a ring loses nothing.
 * `arriving` starts at what the links bring to a port, otherwise at what the port puts on them.
 */
function walk(graph: Graph, start: PortNode, arriving: boolean): Power {
  const senders = new Set<string>(), amplifiers = new Set<string>(), seen = new Set<string>();
  const into = (n: PortNode) => { for (const f of graph.flowsInto(n)) if (graph.isCarrier(f)) outOf(f.from); };
  const outOf = (n: PortNode) => {
    if (seen.has(n.key)) return;
    seen.add(n.key);
    const paths = graph.pathsTo(n), amplifier = isKind(n.model.kind, 'amplifier');
    if (!paths.length || isTransmitter(n)) {
      if (isAntennaPort(n)) senders.add(n.unit.id);
      if (amplifier) amplifiers.add(n.unit.id);
      return;
    }
    for (const { path, from } of paths) {
      if (amplifier && !isReturnPath(n.model, path)) amplifiers.add(n.unit.id);
      into(from);
    }
  };
  (arriving ? into : outOf)(start);
  return { senders: [...senders].sort(), amplifiers: [...amplifiers].sort() };
}

export const powerInto = (graph: Graph, n: PortNode): Power => walk(graph, n, true);
export const powerOutOf = (graph: Graph, n: PortNode): Power => walk(graph, n, false);
