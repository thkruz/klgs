import { linearPowerToDb } from '@klgs/equipment/db';
import { isCarrier, type Graph, type PortNode, type Report } from './graph';
import { isKind } from './kinds';
import { isRfIntoIf } from './mating';
import type { Cause, Signal, Signals } from './signals';
import type { FindingCode } from './codes';
import type { Json, Severity } from './types';

/** Levels closer than this are equal, dB. */
const SAME = 1e-9;

interface Overload { node: PortNode; code: FindingCode; severity: Severity; over: number; signal: Signal; values: Record<string, Json> }

/** Order of stages, levels and power at every port that a signal reaches. */
export function checkSignals(graph: Graph, signals: Signals, report: Report): void {
  for (const f of graph.flows.filter(isCarrier)) {
    const amplifiers = signals.outOf(f.from)?.amplifiers ?? [];
    const early = amplifiers.length > 0 && isKind(f.to.model.kind, 'upconverter');
    const values: Record<string, Json> = {
      outMHz: f.from.port.frequencyMHz && [...f.from.port.frequencyMHz], inMHz: f.to.port.frequencyMHz && [...f.to.port.frequencyMHz],
      ...(early && { expected: ['upconverter', 'high-power-amplifier'] }),
    };
    if (early || isRfIntoIf(f.from.port, f.to.port)) report.add('chain-order', 'error', [f.from, f.to], [f.link], values, amplifiers);
    // A test loop behind the amplifier is a possible design, but it is dead while the amplifier is off.
    else if (amplifiers.length && isKind(f.to.model.kind, 'translator')) {
      report.add('chain-order', 'warning', [f.from, f.to], [f.link], { ...values, worksOnlyWithAmplifier: amplifiers }, amplifiers);
    }
  }

  for (const { nodes, model } of graph.units) {
    const passive = isKind(model.kind, 'passive');
    const overloads: Overload[] = [];
    for (const n of nodes) {
      const arriving = signals.into(n);
      if (arriving) {
        overloads.push(...checkHighest(n, arriving, passive, true, report));
        if (!passive) checkLowest(n, arriving, report);
      }
      // An output is checked against its own rating. Without one, the rating of the input holds for the part.
      const leaving = n.links.length && n.port.powerRating && graph.pathsTo(n).length ? signals.outOf(n) : undefined;
      if (leaving) overloads.push(...checkHighest(n, leaving, passive, false, report));
    }
    reportOverloads(graph, overloads, report);
  }
}

function needs(causes: Cause[], n: PortNode, report: Report): void {
  for (const c of causes) report.unknown(c.node, c.missing, c.link, n);
}

function checkHighest(n: PortNode, s: Signal, passive: boolean, input: boolean, report: Report): Overload[] {
  const { damageDbm, damageBasis, levelDbm, powerRating } = n.port;
  // The level at the antenna feed is what it receives, not what it takes.
  const limits = [
    ...(input && damageDbm !== null ? [{ limit: 'damageDbm', dbm: damageDbm, basis: damageBasis }] : []),
    ...(input && !isKind(n.model.kind, 'feed') && levelDbm?.max != null ? [{ limit: 'levelDbm.max', dbm: levelDbm.max, basis: levelDbm.basis }] : []),
  ];
  const watts = powerRating?.kind === 'peak' ? null : powerRating?.watts ?? null;
  const rated = watts === null ? null : { limit: 'powerRating', dbm: linearPowerToDb(watts * 1000), basis: powerRating!.basis };
  if (rated && !s.amplifiers.length) limits.push(rated);
  if (!rated && (powerRating || !limits.length)) {
    report.add('rating-unknown', 'info', [n], [], {
      missing: powerRating ? 'powerRating.watts' : passive ? 'powerRating' : 'damageDbm',
      ...(powerRating?.kind === 'peak' && { ratingKind: 'peak', peakW: powerRating.watts }),
    });
  }

  const out: Overload[] = [];
  const levels = (limitDbm: number, worst: number): Record<string, Json> => ({
    worstDbm: worst, limitDbm, overDb: worst - limitDbm,
    ...(s.assumed.length > 0 && { assumed: s.assumed }),
    ...(s.lossCountedAsZero.length > 0 && { lossCountedAsZero: s.lossCountedAsZero }),
  });
  const compare = (limitDbm: number, over: (severity: Severity, worst: number) => void) => {
    if (s.reach !== null && s.reach > limitDbm + SAME) return over('error', s.reach);
    // A level that is not known without the protection is not known to be safe.
    if (s.free === null) return needs(s.maxCauses, n, report);
    if (s.free > limitDbm + SAME) over('warning', s.free);
  };

  const lowest = limits.sort((a, b) => a.dbm - b.dbm)[0];
  if (lowest) compare(lowest.dbm, (severity, worst) => out.push({
    node: n, code: 'level-over-limit', severity, over: worst - lowest.dbm, signal: s,
    values: { ...levels(lowest.dbm, worst), limit: lowest.limit, limitBasis: lowest.basis, ...(severity === 'warning' && { reliesOn: s.reliesOn }) },
  }));
  if (rated && s.amplifiers.length) compare(rated.dbm, (severity, worst) => {
    const code = severity === 'warning' || !s.reliesOn.length ? 'rating-below-amplifier'
      : s.reliesOn.includes('outputLimitDbm') && s.limited !== null && s.limited > rated.dbm + SAME ? 'rating-below-limit' : 'trip-above-rating';
    out.push({
      node: n, code, severity, over: worst - rated.dbm, signal: s,
      values: {
        ...levels(rated.dbm, worst), ratingW: watts, ratingBasis: rated.basis, ratingKind: powerRating!.kind, unprotectedDbm: s.free,
        ...(s.reliesOn.length > 0 && { reliesOn: s.reliesOn }),
      },
    });
  });
  return out;
}

function checkLowest(n: PortNode, s: Signal, report: Report): void {
  const need = n.port.levelDbm?.min ?? null;
  if (need === null) return report.unknown(n, 'levelDbm.min');
  const values = { needDbm: need, needBasis: n.port.levelDbm!.basis, lowestDbm: s.min, highestDbm: s.reach, ...(s.assumed.length > 0 && { assumed: s.assumed }) };
  if (s.reach !== null && s.reach < need - SAME) return report.add('level-below-need', 'error', [n], n.links, values, s.via);
  if (s.reach === null) needs(s.maxCauses, n, report);
  if (s.min === null) needs(s.minCauses, n, report);
  else if (s.min < need - SAME) report.add('level-below-need', 'warning', [n], n.links, values, s.via);
}

/** Power findings of one part come together: the port with the highest overload gives the values. */
function reportOverloads(graph: Graph, overloads: Overload[], report: Report): void {
  const groups = new Map<string, Overload[]>();
  for (const o of overloads) {
    const key = o.code === 'level-over-limit' ? `${o.code} ${o.node.key}` : `${o.code} ${o.severity}`;
    groups.set(key, [...groups.get(key) ?? [], o]);
  }
  for (const group of groups.values()) {
    const worst = group.reduce((a, b) => b.over > a.over + SAME ? b : a);
    const power = worst.code !== 'level-over-limit';
    const settings = worst.signal.amplifiers.map((id) => graph.units.find((u) => u.unit.id === id)!.unit.settings);
    const highest = (key: 'outputLimitDbm' | 'tripDbm') => {
      const set = settings.map((s) => s[key]).filter((v) => typeof v === 'number');
      return set.length ? { [key]: Math.max(...set) } : {};
    };
    report.add(worst.code, worst.severity, [worst, ...group.filter((o) => o !== worst)].map((o) => o.node), power ? [] : graph.flowsInto(worst.node).map((f) => f.link),
      power ? { ...worst.values, at: worst.node.key, ...highest('outputLimitDbm'), ...highest('tripDbm') } : worst.values,
      power ? [worst.node.unit.id, ...worst.signal.amplifiers] : worst.signal.via);
  }
}
