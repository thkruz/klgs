import { linearPowerToDb } from '@klgs/equipment/db';
import { amplifies, compare, flowDirection, isFiber, isSignal, type Graph, type PortNode, type Report } from './graph';
import { isKind } from './kinds';
import { isRfIntoIf } from './mating';
import { powerInto, powerOutOf } from './reach';
import { outputLimit, union, unlessStated, type AssumedValue, type Cause, type Protection, type Signal, type Signals } from './signals';
import type { FindingCode } from './codes';
import type { Basis, Json, Severity } from './types';

/** Levels closer than this are equal, dB. */
const SAME = 1e-9;

interface Overload { node: PortNode; code: FindingCode; severity: Severity; over: number; signal: Signal; values: Record<string, Json> }

/** Order of stages, levels and power at every port that a signal reaches. */
export function checkSignals(graph: Graph, signals: Signals, report: Report): void {
  for (const f of graph.flows.filter((f) => graph.isCarrier(f))) {
    const amplifiers = signals.outOf(f.from)?.amplifiers ?? [];
    const early = amplifiers.length > 0 && isKind(f.to.model.kind, 'upconverter');
    const values: Record<string, Json> = {
      outMHz: f.from.port.frequencyMHz && [...f.from.port.frequencyMHz], inMHz: f.to.port.frequencyMHz && [...f.to.port.frequencyMHz],
      ...(early && { expected: ['upconverter', 'high-power-amplifier'] }),
    };
    if (early || isRfIntoIf(f.from.port, f.to.port)) report.add('chain-order', 'error', [f.from, f.to], [f.link], values, amplifiers);
    // A test loop behind the amplifier is a possible design, but this input is dead while the amplifier is off.
    else if (amplifiers.length && (f.to.unit.mustWorkWithAmplifierOff || isKind(f.to.model.kind, 'translator'))) {
      const others = graph.units.find((u) => u.unit === f.to.unit)!.nodes.filter((n) => n !== f.to && isSignal(n) && signals.into(n)?.amplifiers.length === 0);
      report.add('chain-order', f.to.unit.mustWorkWithAmplifierOff ? 'error' : 'warning', [f.from, f.to], [f.link], {
        ...values, ...(others.length ? { alsoFedBeforeAmplifier: others.map((n) => n.key) } : { worksOnlyWithAmplifier: amplifiers }),
      }, amplifiers);
    }
  }

  checkSentIntoOutputs(graph, report);

  for (const { nodes, model, unit } of graph.units) {
    const passive = isKind(model.kind, 'passive');
    const overloads: Overload[] = [];
    if (isKind(model.kind, 'amplifier') && typeof unit.settings.tripDbm === 'number' && outputLimit(unit) === null) checkTrip(graph, signals, nodes, unit.settings.tripDbm, report);
    for (const n of nodes) {
      // The levels of a fiber port are those of the light.
      if (isFiber(n)) continue;
      const passed: AssumedValue[] = [];
      const arriving = signals.into(n);
      if (arriving) {
        overloads.push(...checkHighest(n, arriving, passive, true, passed, report));
        // What an antenna receives says nothing about the output of an amplifier that faces it.
        if (!passive && !(arriving.received && isAmplifierOutput(graph, n))) checkLowest(n, arriving, passed, report);
        if (model.kind === 'swr-meter') checkReading(n, arriving, report);
        checkDeadEnd(graph, n, report);
      }
      if (isKind(model.kind, 'analyzer')) checkAnalyzer(graph, n, report);
      // An output is checked against its own rating. Without one, the rating of the input holds for the part.
      const leaving = n.links.length && n.port.powerRating && graph.pathsTo(n).length ? signals.outOf(n) : undefined;
      if (leaving) overloads.push(...checkHighest(n, leaving, passive, false, passed, report));
      if (passed.length) report.add('assumed-value', 'info', [n], [], { assumed: union([passed]) });
    }
    reportOverloads(graph, overloads, report);
  }
}

/**
 * A transceiver does not say that it sends into a port as an output does. Where its power meets an output, the trace
 * ends there, so the link is reported.
 */
function checkSentIntoOutputs(graph: Graph, report: Report): void {
  if (!graph.units.some((u) => isKind(u.model.kind, 'transceiver'))) return;
  for (const { link, from, to } of graph.joints) {
    for (const [n, other] of [[from, to], [to, from]] as const) {
      if (flowDirection(other) !== 'out') continue;
      const { proven, unproven } = powerOutOf(graph, n);
      if (proven.senders.length + unproven.senders.length) report.add('output-to-output', proven.senders.length ? 'error' : 'warning', [from, to], [link]);
    }
  }
}

/** The analyzer is not made for any transmit power, so this needs no level. */
function checkAnalyzer(graph: Graph, n: PortNode, report: Report): void {
  const { proven, unproven } = powerInto(graph, n);
  for (const [{ senders, amplifiers }, severity] of [[proven, 'error'], [unproven, 'warning']] as const) {
    const from = union([senders, amplifiers]);
    if (from.length) report.add('power-into-analyzer', severity, [n], graph.flowsInto(n).map((f) => f.link), { from }, from);
  }
}

/**
 * Transmit power at a port of a passive part from which no path leads on. A load and a feed are ends.
 */
function checkDeadEnd(graph: Graph, n: PortNode, report: Report): void {
  const { kind, paths } = n.model;
  if (!isKind(kind, 'passive') || isKind(kind, 'feed') || kind === 'load') return;
  if (paths.some((p) => !p.carries && p.from === n.port.id)) return;
  const { proven, unproven } = powerInto(graph, n);
  const senders = union([proven.senders, unproven.senders]).sort();
  if (senders.length) report.add('no-path', 'warning', [n], graph.flowsInto(n).map((f) => f.link), { from: senders }, senders);
}

/** Below its range an SWR meter shows nothing useful, and nothing is harmed. What an antenna receives is not measured. */
function checkReading(n: PortNode, s: Signal, report: Report): void {
  const need = n.port.levelDbm?.min ?? null;
  if (need === null || s.received) return;
  if (s.min === null) return needs(s.minCauses, n, report);
  if (s.min < need - SAME) {
    report.add('level-below-need', 'warning', [n], n.links, { needDbm: need, needBasis: n.port.levelDbm!.basis, lowestDbm: s.min, highestDbm: s.reach, ...assumedIn(s.assumedLow) }, s.via);
  }
}

/** A port to which a two-way amplifier only leads signals back is no output of its power stage. */
const isBackOnly = (graph: Graph, n: PortNode) => {
  const paths = graph.pathsTo(n);
  return paths.length > 0 && paths.every(({ path }) => !amplifies(n.model, path));
};

/** A trip below the lowest output always acts. With an output limit, the limit is what counts. */
function checkTrip(graph: Graph, signals: Signals, nodes: PortNode[], tripDbm: number, report: Report): void {
  const outputs = nodes.filter((n) => n.links.length && n.port.direction !== 'in' && isSignal(n) && !isBackOnly(graph, n))
    .flatMap((node) => { const s = signals.outOf(node); return s ? [{ node, s }] : []; });
  for (const { node, s } of outputs) if (s.min === null) needs(s.minCauses, node, report);
  const always = outputs.filter(({ s }) => s.min !== null && s.min > tripDbm + SAME).sort((a, b) => b.s.min! - a.s.min!)[0];
  if (always) report.add('trip-below-limit', 'warning', [], [], { tripDbm, lowestDbm: always.s.min, at: always.node.key, ...assumedIn(always.s.assumedLow) }, [always.node.unit.id]);
}

function needs(causes: Cause[], n: PortNode, report: Report): void {
  for (const c of causes) report.unknown(c.node, c.missing, c.link, n);
}

function checkHighest(n: PortNode, s: Signal, passive: boolean, input: boolean, passed: AssumedValue[], report: Report): Overload[] {
  const { damageDbm, damageBasis, levelDbm, powerRating } = n.port;
  // The level at the antenna feed is what it receives, not what it takes.
  const limits = [
    ...(input && damageDbm !== null ? [{ limit: 'damageDbm', dbm: damageDbm, basis: damageBasis }] : []),
    ...(input && !isKind(n.model.kind, 'feed') && levelDbm?.max != null ? [{ limit: 'levelDbm.max', dbm: levelDbm.max, basis: levelDbm.basis }] : []),
  ];
  // Whatever the kind of the rating, more continuous power than its number is too much.
  const watts = powerRating?.watts ?? null;
  const rated = watts === null ? null : { limit: 'powerRating', dbm: linearPowerToDb(watts * 1000), basis: powerRating!.basis };
  if (rated && !s.amplifiers.length) limits.push(rated);

  const out: Overload[] = [];
  const levels = (limitDbm: number, worst: number): Record<string, Json> => ({
    worstDbm: worst, limitDbm, overDb: worst - limitDbm,
    ...assumedIn(s.assumed, s.assumedProtection),
    ...(s.lossCountedAsZero.length > 0 && { lossCountedAsZero: s.lossCountedAsZero }),
  });
  /** `held` is true when a protection keeps the level at or below the limit. */
  const judge = ({ limit, dbm: limitDbm, basis }: { limit: string; dbm: number; basis: Basis }, over: (severity: Severity, worst: number, held: boolean) => void) => {
    // A loss that is not known can be high enough, so what depends on it is not certain.
    if (s.certain > limitDbm + SAME) {
      // What is known is too much already, whatever the rest is.
      if (s.reach === null) needs(s.maxCauses, n, report);
      return over('error', s.reach ?? s.certain, false);
    }
    if (s.reach !== null && s.reach > limitDbm + SAME) return over('warning', s.reach, false);
    // A level that is not known without the protection is not known to be safe.
    if (s.free === null) return needs(s.maxCauses, n, report);
    if (s.free > limitDbm + SAME) return over('warning', s.free, true);
    // A rating without a basis is reported as unknown.
    passed.push(...s.assumed, ...(limit === 'powerRating' && basis === 'not-stated' ? [] : unlessStated({ port: n.key }, limit, basis)));
  };
  /** The protections that keep the level at or below a limit, each on its own. */
  const reliesOn = (limitDbm: number): Protection[] => {
    const at = { outputLimitDbm: s.limited, tripDbm: s.tripped };
    const enough = s.protections.filter((p) => at[p] !== null && at[p] <= limitDbm + SAME);
    return enough.length ? enough : s.protections;
  };

  const lowest = limits.sort((a, b) => a.dbm - b.dbm)[0];
  if (lowest) judge(lowest, (severity, worst, held) => out.push({
    node: n, code: 'level-over-limit', severity, over: worst - lowest.dbm, signal: s,
    values: { ...levels(lowest.dbm, worst), limit: lowest.limit, limitBasis: lowest.basis, ...(held && { reliesOn: reliesOn(lowest.dbm) }) },
  }));
  if (rated && s.amplifiers.length) judge(rated, (severity, worst, held) => {
    const code = held || !s.protections.length ? 'rating-below-amplifier'
      : s.protections.includes('outputLimitDbm') && s.limited !== null && s.limited > rated.dbm + SAME ? 'rating-below-limit' : 'trip-above-rating';
    out.push({
      node: n, code, severity, over: worst - rated.dbm, signal: s,
      values: {
        ...levels(rated.dbm, worst), ratingW: watts, ratingBasis: rated.basis, ratingKind: powerRating!.kind, unprotectedDbm: s.free,
        ...(held && { reliesOn: reliesOn(rated.dbm) }),
      },
    });
  });

  const limited = powerRating?.kind === 'time-limited' && powerRating.seconds != null;
  if (rated && limited && !s.received && s.reach !== null && s.reach <= rated.dbm + SAME) {
    report.add('rating-time-limited', 'warning', [n], [], { seconds: powerRating.seconds!, ratingW: watts, worstDbm: s.reach, limitDbm: rated.dbm });
  }

  // A level that the port survives can still be too much for it to work.
  if (input && !passive && !isKind(n.model.kind, 'feed') && limits.length && levelDbm?.max == null) report.unknown(n, 'levelDbm.max');
  const missing = !powerRating ? limits.length ? null : passive ? 'powerRating' : 'damageDbm'
    : watts === null || powerRating.kind === 'peak' ? 'powerRating.watts'
    : powerRating.kind === 'not-stated' ? 'powerRating.kind' : powerRating.kind === 'time-limited' && !limited ? 'powerRating.seconds' : powerRating.basis === 'not-stated' ? 'powerRating.basis' : null;
  const tooLow = out.some((o) => o.severity === 'error' && (o.code !== 'level-over-limit' || o.values.limit === 'powerRating'));
  if (missing && !tooLow) report.add('rating-unknown', 'info', [n], [], { missing, ...(powerRating?.kind === 'peak' && { ratingKind: 'peak', peakW: watts }) });
  return out;
}

const assumedIn = (...lists: AssumedValue[][]): Record<string, Json> => lists.some((l) => l.length) ? { assumed: union(lists) } : {};

/** Where a path of an amplifier gives power. What an antenna sends into it says nothing about what it puts out. */
const isAmplifierOutput = (graph: Graph, n: PortNode): boolean => graph.pathsTo(n).some(({ path }) => amplifies(n.model, path));

function checkLowest(n: PortNode, s: Signal, passed: AssumedValue[], report: Report): void {
  const need = n.port.levelDbm?.min ?? null;
  if (need === null) return report.unknown(n, 'levelDbm.min');
  const values = { needDbm: need, needBasis: n.port.levelDbm!.basis, lowestDbm: s.min, highestDbm: s.reach };
  if (s.reach !== null && s.reach < need - SAME) return report.add('level-below-need', 'error', [n], n.links, { ...values, ...assumedIn(s.assumed, s.assumedProtection) }, s.via);
  if (s.reach === null) needs(s.maxCauses, n, report);
  if (s.min === null) needs(s.minCauses, n, report);
  else if (s.min < need - SAME) report.add('level-below-need', 'warning', [n], n.links, { ...values, ...assumedIn(s.assumedLow) }, s.via);
  else passed.push(...s.assumedLow, ...unlessStated({ port: n.key }, 'levelDbm.min', n.port.levelDbm!.basis));
}

/** Power findings of one part come together: the port with the highest overload gives the values. */
function reportOverloads(graph: Graph, overloads: Overload[], report: Report): void {
  const groups = new Map<string, Overload[]>();
  for (const o of overloads) {
    const key = o.code === 'level-over-limit' ? `${o.code} ${o.node.key}` : `${o.code} ${o.severity}`;
    groups.set(key, [...groups.get(key) ?? [], o]);
  }
  for (const group of groups.values()) {
    // Of equal ones, the first by name, so that the order of the plan does not matter.
    const worst = group.reduce((a, b) => b.over > a.over + SAME || (b.over > a.over - SAME && compare(b.node.key, a.node.key) < 0) ? b : a);
    const power = worst.code !== 'level-over-limit';
    const amplifiers = worst.signal.amplifiers.map((id) => graph.units.find((u) => u.unit.id === id)!.unit);
    const highest = (key: Protection) => {
      const set = amplifiers.map((u) => key === 'tripDbm' ? u.settings.tripDbm : outputLimit(u)).filter((v) => typeof v === 'number');
      return set.length ? { [key]: Math.max(...set) } : {};
    };
    report.add(worst.code, worst.severity, [worst, ...group.filter((o) => o !== worst)].map((o) => o.node), power ? [] : graph.flowsInto(worst.node).map((f) => f.link),
      power ? { ...worst.values, at: worst.node.key, ...highest('outputLimitDbm'), ...highest('tripDbm') } : worst.values,
      power ? [worst.node.unit.id, ...worst.signal.amplifiers] : worst.signal.via);
  }
}
