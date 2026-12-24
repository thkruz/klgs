import type { Graph, PortNode, Report } from './graph';
import { isReference } from './graph';

export type Supply = 'dc' | '10MHz';

const role = (n: PortNode, kind: Supply) => kind === 'dc' ? n.port.dc?.role : n.port.ref10MHz;

/** Ports inside the unit that pass a supply on to this port. Without any, the port makes the supply itself. */
export function feedingPorts(graph: Graph, n: PortNode, kind: Supply): PortNode[] {
  const own = kind === '10MHz' && isReference(n) ? graph.pathsTo(n).map((p) => p.from).filter(isReference) : [];
  return [...graph.pathsTo(n, kind).map((p) => p.from), ...own];
}

/** Follows a supply to its origin. Returns the port where it ends when it does not get there. */
function deadEnd(graph: Graph, report: Report, n: PortNode, kind: Supply, seen: Set<PortNode> = new Set()): PortNode | null {
  if (seen.has(n)) return n;
  seen.add(n);
  const feeding = feedingPorts(graph, n, kind);
  if (!feeding.length) return null;
  let end = feeding[0]!;
  for (const f of feeding) {
    end = f;
    for (const p of graph.partners(f)) {
      if (role(p, kind) === 'supplies') {
        const further = deadEnd(graph, report, p, kind, seen);
        if (!further) return null;
        end = further;
      } else if (role(p, kind) == null) {
        report.unknown(p, kind === 'dc' ? 'dc' : 'ref10MHz', undefined, n);
        return null;
      }
    }
  }
  return end;
}

/** DC supply and 10 MHz reference: they reach the ports that need them, and no others. */
export function checkSupplies(graph: Graph, report: Report): void {
  for (const n of graph.nodes.values()) {
    const partners = graph.partners(n);
    // An open port is a matter of `required`.
    if (!partners.length) continue;
    for (const kind of ['dc', '10MHz'] as const) {
      if (role(n, kind) !== 'needs') continue;
      const suppliers = partners.filter((p) => role(p, kind) === 'supplies');
      if (kind === '10MHz' && !suppliers.length) {
        const maybe = partners.filter((p) => p.port.ref10MHz === null && isReference(p) && p.port.direction !== 'in');
        for (const p of maybe) report.unknown(p, 'ref10MHz', undefined, n);
        if (maybe.length) continue;
      }
      const ends = suppliers.map((p) => deadEnd(graph, report, p, kind));
      if (ends.includes(null)) { if (kind === 'dc') checkVoltage(n, suppliers, report); continue; }
      report.add(kind === 'dc' ? 'dc-supply-missing' : 'reference-missing', 'error', [n, ...ends.flatMap((e) => e ?? [])], n.links, {}, [n.unit.id, ...partners.map((p) => p.unit.id)]);
    }
    if (n.port.dc?.role !== 'supplies' || deadEnd(graph, report, n, 'dc')) continue;
    for (const p of partners) {
      if (p.port.dc === null) report.unknown(p, 'dc', undefined, n);
      // Two supplies against each other are as wrong as a port that takes no DC. That finding needs only one of the two.
      else if (p.port.dc.role === 'forbidden' || (p.port.dc.role === 'supplies' && (n.key < p.key || deadEnd(graph, report, p, 'dc')))) {
        report.add('dc-into-port', 'error', [p, n], n.links.filter((l) => p.links.includes(l)), { volts: n.port.dc.volts, role: p.port.dc.role });
      }
    }
  }
}

function checkVoltage(n: PortNode, suppliers: PortNode[], report: Report): void {
  const { minV, maxV } = n.port.dc!;
  if (minV === null) report.unknown(n, 'dc.minV');
  if (maxV === null) report.unknown(n, 'dc.maxV');
  for (const p of suppliers) {
    const volts = p.port.dc!.volts;
    if (volts === null) report.unknown(p, 'dc.volts', undefined, n);
    else if ((minV !== null && volts < minV) || (maxV !== null && volts > maxV)) {
      report.add('dc-voltage-mismatch', 'error', [n, p], n.links, { volts, minV, maxV });
    }
  }
}
