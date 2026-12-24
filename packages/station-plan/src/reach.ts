import { amplifies, isAntennaPort, isTransmitter, type Graph, type PortNode } from './graph';
import { isKind } from './kinds';

/** Units whose power can get somewhere. */
export interface Senders { senders: string[]; amplifiers: string[] }
export interface Power {
  proven: Senders;
  /** Those left when there are too many switch positions to try them all, and none of those tried lets their power through. */
  unproven: Senders;
}

/** After this many ports, each counted once for every set of positions, the walk stops trying positions. */
const MAX_VISITS = 5_000;

/** By unit, the position that the way so far needs. */
type Positions = ReadonlyMap<string, string>;

/**
 * A walk back to where power comes from. It uses no levels, so a ring loses nothing.
 * `arriving` starts at what the links bring to a port, otherwise at what the port puts on them.
 * With `switching`, one way uses each switch in one position only. `complete` is false when that takes too long.
 * It follows one way to its end before the next, or with `nearFirst` all ways at once.
 */
function walk(graph: Graph, start: PortNode, arriving: boolean, switching: boolean, nearFirst = false): Senders & { complete: boolean } {
  const senders = new Set<string>(), amplifiers = new Set<string>(), seen = new Set<string>();
  const next: { n: PortNode; at: Positions }[] = [];
  const into = (n: PortNode, at: Positions) => { for (const f of graph.carriersInto(n)) next.push({ n: f.from, at }); };
  if (arriving) into(start, new Map()); else next.push({ n: start, at: new Map() });
  let complete = true;
  let done = 0;
  const take = () => nearFirst ? next[done++] : next.pop();
  for (let step = take(); step; step = take()) {
    const { n, at } = step;
    const key = JSON.stringify([n.key, ...[...at].sort(([a], [b]) => a < b ? -1 : 1)]);
    if (seen.has(key)) continue;
    seen.add(key);
    if (switching && seen.size > MAX_VISITS) { complete = false; break; }
    const paths = graph.signalPathsTo(n), amplifier = isKind(n.model.kind, 'amplifier');
    if (!paths.length || isTransmitter(n)) {
      if (isAntennaPort(n)) senders.add(n.unit.id);
      if (amplifier) amplifiers.add(n.unit.id);
      continue;
    }
    for (const { path, from } of paths) {
      const set = at.get(n.unit.id);
      if (switching && path.position !== null && set !== undefined && set !== path.position) continue;
      if (amplifies(n.model, path)) amplifiers.add(n.unit.id);
      into(from, switching && path.position !== null ? new Map(at).set(n.unit.id, path.position) : at);
    }
  }
  return { senders: [...senders].sort(), amplifiers: [...amplifiers].sort(), complete };
}

function power(graph: Graph, start: PortNode, arriving: boolean): Power {
  const none: Senders = { senders: [], amplifiers: [] };
  const any = walk(graph, start, arriving, false);
  // Most ports get no power at all, whatever the switches do.
  if (!any.senders.length && !any.amplifiers.length) return { proven: none, unproven: none };
  const deep = walk(graph, start, arriving, true);
  if (deep.complete) return { proven: deep, unproven: none };
  // Of too many ways, those that are near and some that are far are tried.
  const near = walk(graph, start, arriving, true, true);
  const found = (key: keyof Senders) => any[key].filter((id) => deep[key].includes(id) || near[key].includes(id));
  const rest = (key: keyof Senders) => any[key].filter((id) => !deep[key].includes(id) && !near[key].includes(id));
  return { proven: { senders: found('senders'), amplifiers: found('amplifiers') }, unproven: { senders: rest('senders'), amplifiers: rest('amplifiers') } };
}

export const powerInto = (graph: Graph, n: PortNode): Power => power(graph, n, true);
export const powerOutOf = (graph: Graph, n: PortNode): Power => power(graph, n, false);
