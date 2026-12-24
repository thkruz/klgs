import type { FindingCode } from './codes';
import { checkAssemblies } from './assemblies';
import { checkFeeds, checkOpenPorts, checkPaths, checkRedundancy, checkSwitches } from './chain';
import { Graph, Report } from './graph';
import { checkSignals } from './levels';
import { checkMains } from './mains';
import { checkMating, checkPorts, checkRequiredLinks } from './mating';
import { findUnknownReferences, type UnknownReference } from './read';
import { checkModels, checkSettings } from './settings';
import { Signals } from './signals';
import { checkSupplies } from './supplies';
import type { Finding, StationPlan } from './types';

export type StationFinding = Finding<FindingCode>;

/** Checks the connections of a station. The same plan always gives the same findings in the same order. */
export function checkStation(plan: StationPlan): StationFinding[] {
  const graph = new Graph(plan);
  const report = new Report();
  const declaredOpen = new Set(plan.open.filter((o) => o.declared).map((o) => `${o.unit}:${o.port}`));
  checkReferences(plan, graph, report);
  checkMating(graph, report);
  checkAssemblies(graph, report);
  checkPorts(graph, new Set(plan.open.map((o) => `${o.unit}:${o.port}`)), report);
  checkRequiredLinks(graph, plan.requiredLinks, report);
  checkModels(graph, report);
  checkSettings(graph, report);
  checkSignals(graph, new Signals(graph, report), report);
  checkSupplies(graph, report);
  checkMains(graph, report);
  checkPaths(graph, declaredOpen, report);
  checkFeeds(plan, graph, report);
  checkSwitches(graph, report);
  checkOpenPorts(graph, declaredOpen, report);
  checkRedundancy(plan, graph, report);
  return report.list();
}

/** One finding for each name that does not exist, with every place that uses it. */
function checkReferences(plan: StationPlan, graph: Graph, report: Report): void {
  const groups = new Map<string, UnknownReference[]>();
  for (const r of findUnknownReferences(plan)) {
    const key = `${r.what} ${r.name}`;
    groups.set(key, [...groups.get(key) ?? [], r]);
  }
  for (const refs of groups.values()) {
    const links = plan.links.filter((l) => refs.some((r) => r.link === l.id));
    const ends = links.flatMap((l) => [l.from, l.to]).flatMap((e) => graph.node(e.unit, e.port) ?? []);
    const { what, name } = refs[0]!;
    report.add('unknown-end', 'error', ends, links, { what, name, fields: refs.map((r) => r.field) }, what === 'unit' ? [name] : []);
  }
}

/**
 * Counts findings by code and port, for a comparison with a reviewed list. The key is `code unit:port`,
 * `code unit` for a finding without a port, and the code alone when there is neither. A finding with several ports counts once for each.
 */
export function countFindings(findings: readonly Finding[]): Record<string, number> {
  const counts = new Map<string, number>();
  for (const f of findings) {
    const places = f.ports.length ? f.ports : f.units.length ? f.units.slice(0, 1) : [''];
    for (const p of places) {
      const key = `${f.code} ${p}`.trimEnd();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return Object.fromEntries([...counts].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}
