import { dbToLinearPower, linearPowerToDb } from '@klgs/equipment/db';
import { isCarrier, type Flow, type Graph, type PortNode, type Report } from './graph';
import { isKind } from './kinds';
import { classConflict, isRfIntoIf } from './mating';
import type { InternalPath, Link, Range } from './types';

/** A value that is not known and keeps a level from being known. */
export interface Cause { node: PortNode; missing: string; link?: Link }
export interface AssumedValue { port: string; value: string; basis: string; [key: string]: string }

/**
 * What can arrive at or leave a port, all carriers together, dBm.
 * The upper values are limits: every stage at its highest gain, and an unknown loss of a passive part or cable counted as zero.
 */
export interface Signal {
  /** `broken`: an error is reported upstream, so the frequencies say nothing more. */
  range: Range | null | 'broken';
  /** Highest level with no output limit and no trip. */
  free: number | null;
  /** Highest level that the output limits allow. */
  limited: number | null;
  /** Highest level before every protection has acted. */
  reach: number | null;
  /** Lowest level: every stage at its lowest gain and one source on. */
  min: number | null;
  maxCauses: Cause[];
  minCauses: Cause[];
  /** The last amplifier passed, or several after a combiner. */
  amplifiers: string[];
  reliesOn: string[];
  /** Units passed since the stage that sets the highest level. */
  via: string[];
  assumed: AssumedValue[];
  lossCountedAsZero: string[];
}

const union = <T>(lists: T[][]) => [...new Set(lists.flat())];

function merge(signals: Signal[], level: Pick<Signal, 'free' | 'limited' | 'reach'>): Signal {
  const ranges = signals.map((s) => s.range).filter((r) => r !== 'broken');
  const known = ranges.filter((r) => r !== null);
  const lows = signals.map((s) => s.min);
  return {
    ...level,
    range: !ranges.length ? 'broken' : known.length < ranges.length ? null : [Math.min(...known.map((r) => r[0])), Math.max(...known.map((r) => r[1]))],
    min: lows.includes(null) ? null : Math.min(...lows as number[]),
    maxCauses: union(signals.map((s) => s.maxCauses)),
    minCauses: union(signals.map((s) => s.minCauses)),
    amplifiers: union(signals.map((s) => s.amplifiers)),
    reliesOn: union(signals.map((s) => s.reliesOn)),
    via: union(signals.map((s) => s.via)),
    assumed: [...new Map(signals.flatMap((s) => s.assumed).map((a) => [JSON.stringify(a), a])).values()],
    lossCountedAsZero: union(signals.map((s) => s.lossCountedAsZero)),
  };
}

function combine(signals: Signal[], how: (levels: number[]) => number): Signal {
  if (signals.length === 1) return signals[0]!;
  const of = (key: 'free' | 'limited' | 'reach') => {
    const levels = signals.map((s) => s[key]);
    return levels.includes(null) ? null : how(levels as number[]);
  };
  return merge(signals, { free: of('free'), limited: of('limited'), reach: of('reach') });
}

/** Signals that are present together: their average powers add. */
const together = (signals: Signal[]) => combine(signals, (l) => linearPowerToDb(l.reduce((sum, dbm) => sum + dbToLinearPower(dbm), 0)));
/** Signals of which one at a time is present, by switch position. */
const oneOf = (signals: Signal[]) => combine(signals, (l) => Math.max(...l));

export const isInside = (r: Range, port: Range) => r[0] >= port[0] && r[1] <= port[1];
function overlap(a: Range, b: Range): Range | null {
  const r: Range = [Math.max(a[0], b[0]), Math.min(a[1], b[1])];
  return r[0] <= r[1] ? r : null;
}

/** The oscillator frequency in use, or `wrong` when the model does not offer it. */
export function oscillator(n: PortNode): number | null | 'wrong' {
  const { loMHz, loOptionsMHz } = n.model;
  const set = n.unit.settings.loMHz as number | null | undefined;
  if (set === null || set === undefined) return loMHz ?? (loOptionsMHz?.length === 1 ? loOptionsMHz[0]! : null);
  const offered = loOptionsMHz ?? (loMHz === null ? null : [loMHz]);
  return offered && !offered.includes(set) ? 'wrong' : set;
}

/** Follows every signal through the station. Each port has a signal that arrives by its links and one that leaves by them. */
export class Signals {
  private readonly arriving = new Map<string, Signal | undefined>();
  private readonly leaving = new Map<string, Signal | undefined>();
  private readonly open = new Set<string>();

  constructor(private readonly graph: Graph, private readonly report: Report) {}

  /** What arrives at a port by its links, or undefined when nothing does. */
  into(n: PortNode): Signal | undefined {
    return this.once(this.arriving, 'in', n, () => {
      const flows = this.graph.flowsInto(n).filter(isCarrier);
      const parts = flows.flatMap((f) => { const s = this.outOf(f.from); return s ? [this.throughLink(f, s)] : []; });
      if (!parts.length) return undefined;
      const s = together(parts);
      return { ...s, range: this.accepted(n, s, flows) };
    });
  }

  /** What leaves a port by its links. */
  outOf(n: PortNode): Signal | undefined {
    return this.once(this.leaving, 'out', n, () => {
      const paths = this.graph.pathsTo(n);
      if (!paths.length) return this.source(n);
      const amplifier = isKind(n.model.kind, 'amplifier');
      const parts = paths.flatMap(({ path, from }) => {
        // An amplifier can give its full power whatever the plan says about its input.
        const s = this.into(from) ?? (amplifier ? this.nothingKnown(n) : undefined);
        return s ? [{ position: path.position, signal: this.throughPath(n, path, s) }] : [];
      });
      if (!parts.length) return undefined;
      const always = parts.filter((p) => p.position === null);
      const positions = [...new Set(parts.flatMap((p) => p.position ?? []))];
      if (!positions.length) return together(always.map((p) => p.signal));
      return oneOf(positions.map((pos) => together([...always, ...parts.filter((p) => p.position === pos)].map((p) => p.signal))));
    });
  }

  private once(memo: Map<string, Signal | undefined>, side: string, n: PortNode, make: () => Signal | undefined): Signal | undefined {
    if (memo.has(n.key)) return memo.get(n.key);
    const id = `${side} ${n.key}`;
    if (this.open.has(id)) return { ...this.nothingKnown(n), maxCauses: [{ node: n, missing: 'levelInLoop' }], minCauses: [{ node: n, missing: 'levelInLoop' }] };
    this.open.add(id);
    const s = make();
    this.open.delete(id);
    memo.set(n.key, s);
    return s;
  }

  private nothingKnown(n: PortNode): Signal {
    return {
      range: 'broken', free: null, limited: null, reach: null, min: null, maxCauses: [], minCauses: [],
      amplifiers: [], reliesOn: [], via: [n.unit.id], assumed: [], lossCountedAsZero: [],
    };
  }

  private source(n: PortNode): Signal {
    const { levelDbm, frequencyMHz } = n.port;
    const max = levelDbm?.max ?? null, min = levelDbm?.min ?? null;
    if (frequencyMHz === null) this.report.unknown(n, 'frequencyMHz');
    const s: Signal = {
      ...this.nothingKnown(n), range: frequencyMHz, free: max, limited: max, reach: max, min,
      maxCauses: max === null ? [{ node: n, missing: 'levelDbm.max' }] : [],
      minCauses: min === null ? [{ node: n, missing: 'levelDbm.min' }] : [],
      assumed: max !== null && levelDbm!.basis !== 'stated' ? [{ port: n.key, value: 'levelDbm.max', basis: levelDbm!.basis }] : [],
    };
    return isKind(n.model.kind, 'amplifier') ? this.protect(n, s) : s;
  }

  private throughLink(f: Flow, s: Signal): Signal {
    const loss = f.link.lossDb;
    const less = (v: number | null) => v === null ? null : v - (loss ?? 0);
    const out = classConflict(f) || isRfIntoIf(f.from.port, f.to.port) || (s.amplifiers.length && isKind(f.to.model.kind, 'upconverter'));
    return {
      ...s, range: out ? 'broken' : s.range,
      free: less(s.free), limited: less(s.limited), reach: less(s.reach),
      min: loss === null ? null : less(s.min),
      minCauses: loss === null ? [...s.minCauses, { node: f.to, missing: 'lossDb', link: f.link }] : s.minCauses,
      lossCountedAsZero: loss === null ? [...s.lossCountedAsZero, `link ${f.link.id}`] : s.lossCountedAsZero,
    };
  }

  /** Checks the frequencies that arrive at a port and returns those that go on. */
  private accepted(n: PortNode, s: Signal, flows: Flow[]): Signal['range'] {
    const port = n.port.frequencyMHz;
    if (s.range === 'broken') return 'broken';
    if (port === null) { this.report.unknown(n, 'frequencyMHz'); return s.range; }
    if (s.range === null) return port;
    if (isInside(s.range, port)) return s.range;
    const both = overlap(s.range, port);
    this.report.add('frequency-range-mismatch', 'error', [n], flows.map((f) => f.link), { signalMHz: [...s.range], portMHz: [...port], overlapMHz: both && [...both] });
    return both ?? 'broken';
  }

  private throughPath(n: PortNode, path: InternalPath, s: Signal): Signal {
    const passive = isKind(n.model.kind, 'passive');
    const gain = path.gainDb;
    const up = gain?.max ?? (passive ? 0 : null);
    const most = path.saturationDbm ?? (passive ? null : n.port.levelDbm?.max ?? null);
    const raise = (v: number | null) => {
      const linear = v === null || up === null ? null : v + up;
      return most === null ? linear : linear === null ? most : Math.min(linear, most);
    };
    const free = raise(s.free);
    const atMost = most !== null && free === most;
    const mostBasis = path.saturationDbm !== null ? path.basis.saturationDbm ?? 'not-stated' : n.port.levelDbm?.basis ?? 'not-stated';
    const noGain: Cause[] = gain === null ? [{ node: n, missing: 'gainDb' }] : [];
    const lowest = s.min === null || gain === null ? null : s.min + gain.min;
    const out: Signal = {
      ...s,
      range: this.passed(n, path, s.range),
      free, limited: raise(s.limited), reach: raise(s.reach),
      min: lowest === null || most === null ? lowest : Math.min(lowest, most),
      maxCauses: free !== null ? [] : [...s.maxCauses, ...(passive ? [] : noGain)],
      minCauses: [...s.minCauses, ...noGain],
      via: atMost ? [n.unit.id] : union([s.via, [n.unit.id]]),
      assumed: !atMost ? s.assumed : mostBasis === 'stated' ? [] : [{ port: n.key, value: path.saturationDbm !== null ? 'saturationDbm' : 'levelDbm.max', basis: mostBasis }],
      lossCountedAsZero: atMost ? [] : passive && gain === null ? [...s.lossCountedAsZero, `${n.unit.id}:${path.from} to ${path.to}`] : s.lossCountedAsZero,
    };
    return isKind(n.model.kind, 'amplifier') ? this.protect(n, out) : out;
  }

  /** Applies the output limit and the trip of an amplifier. When both exist the limit can fail, and the trip then acts. */
  private protect(n: PortNode, s: Signal): Signal {
    const limit = n.unit.settings.outputLimitDbm as number | null | undefined ?? null;
    const trip = n.unit.settings.tripDbm as number | null | undefined ?? null;
    const cap = (v: number | null, at: number | null) => at === null ? v : v === null ? at : Math.min(v, at);
    return {
      ...s, limited: cap(s.free, limit), reach: cap(s.free, trip ?? limit), min: s.min === null ? null : cap(s.min, limit),
      amplifiers: [n.unit.id],
      reliesOn: [...(limit === null ? [] : ['outputLimitDbm']), ...(trip === null ? [] : ['tripDbm'])],
    };
  }

  /** The frequencies after an internal path: converted, and cut to what the output passes. */
  private passed(n: PortNode, path: InternalPath, r: Signal['range']): Signal['range'] {
    if (r === 'broken' || r === null) return r === null ? n.port.frequencyMHz : r;
    const port = n.port.frequencyMHz;
    const converted = this.converted(n, path, r);
    if (converted === 'broken') return 'broken';
    if (converted === null || port === null) return converted ?? port;
    if (isInside(converted, port)) return converted;
    const both = overlap(converted, port);
    this.report.add(both ? 'frequency-range-clipped' : 'frequency-range-mismatch', both ? 'info' : 'error', [n], [], {
      signalMHz: [...converted], portMHz: [...port], overlapMHz: both && [...both],
    });
    return both ?? 'broken';
  }

  private converted(n: PortNode, path: InternalPath, r: Range): Signal['range'] {
    const { kind, offsetMHz, inverting } = n.model;
    if (isKind(kind, 'translator')) {
      if (offsetMHz === null) { this.report.unknown(n, 'offsetMHz'); return null; }
      return [r[0] - offsetMHz, r[1] - offsetMHz];
    }
    const up = isKind(kind, 'upconverter');
    const from = this.graph.node(n.unit.id, path.from)!;
    // A monitor port of a converter can give the input again.
    if (!(up || isKind(kind, 'downconverter')) || (from.port.signalClass === 'IF') === (n.port.signalClass === 'IF')) return r;
    const lo = oscillator(n);
    if (lo === 'wrong') return 'broken';
    if (lo === null) this.report.unknown(n, 'loMHz');
    if (inverting === null) this.report.unknown(n, 'inverting');
    if (lo === null || inverting === null) return null;
    if (inverting) return [lo - r[1], lo - r[0]];
    return up ? [lo + r[0], lo + r[1]] : [r[0] - lo, r[1] - lo];
  }
}
