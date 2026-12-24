import { dbToLinearPower, linearPowerToDb } from '@klgs/equipment/db';
import { amplifies, flowDirection, isFiber, isReference, isTransmitter, isTwoWay, sentField, type Flow, type Graph, type PortNode, type Report } from './graph';
import { isKind } from './kinds';
import { classConflict, isRfIntoIf } from './mating';
import type { FindingCode } from './codes';
import type { Basis, InternalPath, Link, Range, Severity, Unit } from './types';

/** A value that is not known and keeps a level from being known. */
export interface Cause { node: PortNode; missing: string; link?: Link }
/** A value that is not stated by a source, with the port, unit or link it belongs to. */
export type AssumedValue = Record<string, string>;
export type Protection = 'outputLimitDbm' | 'tripDbm';

/** The value as a list, empty when a source states it. */
export const unlessStated = (place: Record<string, string>, value: string, basis: Basis | undefined): AssumedValue[] =>
  basis === 'stated' ? [] : [{ ...place, value, basis: basis ?? 'not-stated' }];

/** The frequencies of one source. */
export interface Band {
  source: string;
  /** All that the source can send, or null when that is not known. */
  range: Range | null;
  /** What the source is set to send, or null when the plan does not say. */
  inUse: Range | null;
}

/**
 * What can arrive at or leave a port, all carriers together, dBm.
 * The upper values are limits: every stage at its highest gain, and an unknown loss of a passive part or cable counted as zero.
 */
export interface Signal {
  /** A band is left out after an error with its frequencies is reported. */
  bands: Band[];
  /** Highest level with no output limit and no trip. */
  free: number | null;
  /** Highest level that the output limits allow. */
  limited: number | null;
  /** Highest level that the trips allow. */
  tripped: number | null;
  /** Highest level before every protection has acted. */
  reach: number | null;
  /** The part of `reach` that is certain. A level that is not known, or a signal through a loss that is not known, counts as nothing. */
  certain: number;
  /** Lowest level: every stage at its lowest gain and one source on. */
  min: number | null;
  maxCauses: Cause[];
  minCauses: Cause[];
  /** The last amplifier passed and those before it with a protection, or several after a combiner. */
  amplifiers: string[];
  protections: Protection[];
  /** Units passed since the stage that sets the highest level. */
  via: string[];
  /** Assumed values behind the highest level, behind the protections and behind the lowest level. */
  assumed: AssumedValue[];
  assumedProtection: AssumedValue[];
  assumedLow: AssumedValue[];
  lossCountedAsZero: string[];
  /** By switch, the positions in which the signal is present. A switch that is not named does not matter. */
  positions: ReadonlyMap<string, readonly string[]>;
  /** True when all of it comes from antennas, so that it is not power that anything here sends. */
  received: boolean;
}

/** The members of all lists, each once. */
export const union = <T>(lists: T[][]): T[] => [...new Map(lists.flat().map((x) => [typeof x === 'string' ? x : JSON.stringify(x), x])).values()];

type Level = 'free' | 'limited' | 'tripped' | 'reach';

/** The positions in which at least one of the signals is present. */
function inAnyOf(signals: Signal[]): Signal['positions'] {
  const first = signals[0]!.positions;
  return new Map([...first.keys()].filter((unit) => signals.every((s) => s.positions.has(unit)))
    .map((unit) => [unit, union(signals.map((s) => [...s.positions.get(unit)!]))]));
}

/** The signal after a path that a switch closes in one position, or undefined when it needs another position of that switch. */
function inPosition(s: Signal, unit: string, position: string | null): Signal | undefined {
  if (position === null) return s;
  if (s.positions.get(unit)?.includes(position) === false) return undefined;
  return { ...s, positions: new Map(s.positions).set(unit, [position]) };
}

function merge(signals: Signal[], level: Pick<Signal, Level | 'certain'>): Signal {
  const lows = signals.map((s) => s.min);
  return {
    ...level,
    bands: union(signals.map((s) => s.bands)),
    min: lows.includes(null) ? null : Math.min(...lows as number[]),
    maxCauses: [...new Set(signals.flatMap((s) => s.maxCauses))],
    minCauses: [...new Set(signals.flatMap((s) => s.minCauses))],
    amplifiers: union(signals.map((s) => s.amplifiers)),
    protections: union(signals.map((s) => s.protections)),
    via: union(signals.map((s) => s.via)),
    assumed: union(signals.map((s) => s.assumed)),
    assumedProtection: union(signals.map((s) => s.assumedProtection)),
    assumedLow: union(signals.map((s) => s.assumedLow)),
    lossCountedAsZero: union(signals.map((s) => s.lossCountedAsZero)),
    positions: inAnyOf(signals),
    received: signals.every((s) => s.received),
  };
}

function combine(signals: Signal[], how: (levels: number[]) => number): Signal {
  if (signals.length === 1) return signals[0]!;
  const of = (key: Level) => {
    const levels = signals.map((s) => s[key]);
    return levels.includes(null) ? null : how(levels as number[]);
  };
  return merge(signals, { free: of('free'), limited: of('limited'), tripped: of('tripped'), reach: of('reach'), certain: how(signals.map((s) => s.certain)) });
}

/** Signals of which one at a time is present, by switch position. */
const oneOf = (signals: Signal[]) => combine(signals, (l) => Math.max(...l));

/** A switch of which two signals need different positions. */
function conflict(signals: Signal[]): string | undefined {
  for (const [i, a] of signals.entries()) for (const [unit, at] of a.positions) {
    if (signals.slice(i + 1).some((b) => b.positions.get(unit)?.every((p) => !at.includes(p)))) return unit;
  }
  return undefined;
}

/** Signals that meet: the average powers add of those that can be present at the same time. */
function together(signals: Signal[]): Signal {
  const unit = conflict(signals);
  if (unit === undefined) return combine(signals, (l) => linearPowerToDb(l.reduce((sum, dbm) => sum + dbToLinearPower(dbm), 0)));
  const all = union(signals.map((s) => [...s.positions.get(unit) ?? []]));
  // In one position, only the signals that it lets through count, so each step has fewer conflicts.
  return oneOf(all.map((p) => together(signals.filter((s) => s.positions.get(unit)?.includes(p) ?? true))));
}

export const isInside = (r: Range, port: Range) => r[0] >= port[0] && r[1] <= port[1];
/** The common part. Two ranges that only touch have none, unless one of them is a single frequency. */
function overlap(a: Range, b: Range): Range | null {
  const r: Range = [Math.max(a[0], b[0]), Math.min(a[1], b[1])];
  return r[0] < r[1] || (r[0] === r[1] && (a[0] === a[1] || b[0] === b[1])) ? r : null;
}
/** Without the dust of floating point sums, so that a single frequency still fits. */
const exact = (r: Range): Range => [Math.round(r[0] * 1e6) / 1e6, Math.round(r[1] * 1e6) / 1e6];
const unchanged = (r: Range): Range => r;
const hull = (ranges: Range[]): [number, number] => [Math.min(...ranges.map((r) => r[0])), Math.max(...ranges.map((r) => r[1]))];

/** The oscillator frequency in use, or `wrong` when the model does not offer it. */
export function oscillator(n: PortNode): number | null | 'wrong' {
  const { loMHz, loOptionsMHz } = n.model;
  const set = n.unit.settings.loMHz;
  if (set === null || set === undefined) return loMHz ?? (loOptionsMHz?.length === 1 ? loOptionsMHz[0]! : null);
  const offered = loOptionsMHz ?? (loMHz === null ? null : [loMHz]);
  return offered && !offered.includes(set) ? 'wrong' : set;
}

/** Whether a port sends something of its own. A passive part without a path to a port gives nothing there. */
export const sendsOwn = (graph: Graph, n: PortNode): boolean =>
  flowDirection(n) !== 'in' && graph.isSource(n) && (isKind(n.model.kind, 'feed') || !isKind(n.model.kind, 'passive'));

/** The output limit of an amplifier as far as it acts. */
export const outputLimit = (unit: Unit): number | null => unit.settings.levelControl === false ? null : unit.settings.outputLimitDbm ?? null;

/**
 * Whether a signal passes an amplifier before the upconverter. At a port that leads to an intermediate frequency port
 * of the upconverter, as in a transverter, it is on its way down.
 */
export const isAmplifiedTooEarly = ({ to }: Flow, amplifiers: readonly string[]): boolean =>
  amplifiers.length > 0 && isKind(to.model.kind, 'upconverter') && !(to.port.signalClass !== 'IF'
    && to.model.paths.some((p) => !p.carries && p.from === to.port.id && to.model.ports.some((q) => q.id === p.to && q.signalClass === 'IF')));

/** Follows every signal through the station. Each port has a signal that arrives by its links and one that leaves by them. */
export class Signals {
  private readonly arriving = new Map<string, Signal | undefined>();
  private readonly leaving = new Map<string, Signal | undefined>();
  private readonly open = new Set<string>();

  constructor(private readonly graph: Graph, private readonly report: Report) {}

  /** What arrives at a port by its links, or undefined when nothing does. */
  into(n: PortNode): Signal | undefined {
    return this.once(this.arriving, 'in', n, () => {
      const flows = this.graph.carriersInto(n);
      const parts = flows.flatMap((f) => { const s = this.outOf(f.from); return s ? [this.throughLink(f, s)] : []; });
      if (!parts.length) return undefined;
      const s = together(parts);
      return { ...s, bands: this.accepted(n, s.bands, flows) };
    });
  }

  /** What leaves a port by its links. */
  outOf(n: PortNode): Signal | undefined {
    return this.once(this.leaving, 'out', n, () => {
      const paths = this.graph.signalPathsTo(n);
      if (!paths.length || isTransmitter(n)) return this.graph.isSource(n) ? this.source(n) : undefined;
      const amplifier = isKind(n.model.kind, 'amplifier');
      const parts = paths.flatMap(({ path, from }) => {
        // What a two-way amplifier gives, and in which direction, is not judged. That is said wherever a level depends on it.
        const twoWay = isTwoWay(n.model, path);
        // A one-way amplifier can give its full power whatever the plan says about its input.
        const s = twoWay ? this.throughTwoWay(n, path, from) : this.into(from) ?? (amplifier ? this.nothingKnown(n) : undefined);
        const signal = s && inPosition(twoWay ? s : this.throughPath(n, path, s), n.unit.id, path.position);
        return signal ? [{ position: path.position, signal }] : [];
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
    if (this.open.has(id)) return this.unknown(n, 'levelInLoop');
    this.open.add(id);
    const s = make();
    this.open.delete(id);
    memo.set(n.key, s);
    return s;
  }

  /** What a two-way amplifier gives: no level, but its frequencies and that it needs the amplifier. In a ring that leads back into it, the frequencies are not known. */
  private throughTwoWay(n: PortNode, path: InternalPath, from: PortNode): Signal {
    const s = this.unknown(n, 'levelThroughTwoWayAmplifier'), own = amplifies(n.model, path) ? [n.unit.id] : null;
    if (this.dependsOn(from, n)) {
      this.report.unknown(n, 'frequencyThroughTwoWayAmplifier');
      return { ...s, amplifiers: own ?? [] };
    }
    const arriving = this.into(from);
    return { ...s, bands: this.passed(n, path, arriving?.bands ?? []), amplifiers: own ?? arriving?.amplifiers ?? [] };
  }

  /** Whether what arrives at a port can have left another port, whatever the positions of the switches. */
  private dependsOn(arrivingAt: PortNode, leavingFrom: PortNode): boolean {
    const seen = new Set<PortNode>(), next = [arrivingAt];
    for (let at = next.pop(); at; at = next.pop()) {
      for (const { from } of this.graph.carriersInto(at)) {
        if (from === leavingFrom) return true;
        if (seen.has(from) || isTransmitter(from)) continue;
        seen.add(from);
        next.push(...this.graph.signalPathsTo(from).map((p) => p.from));
      }
    }
    return false;
  }

  private unknown(n: PortNode, missing: string): Signal {
    return { ...this.nothingKnown(n), maxCauses: [{ node: n, missing }], minCauses: [{ node: n, missing }] };
  }

  private nothingKnown(n: PortNode): Signal {
    return {
      bands: [], free: null, limited: null, tripped: null, reach: null, certain: -Infinity, min: null, maxCauses: [], minCauses: [], positions: new Map(),
      amplifiers: [], protections: [], via: [n.unit.id], assumed: [], assumedProtection: [], assumedLow: [], lossCountedAsZero: [], received: false,
    };
  }

  /** What a port gives by its own level range. */
  private ownLevel(n: PortNode): Signal {
    const field = sentField(n), levels = n.port[field];
    const max = levels?.max ?? null, min = levels?.min ?? null;
    const known = (value: 'max' | 'min') => levels?.[value] == null ? [] : unlessStated({ port: n.key }, `${field}.${value}`, levels.basis);
    return {
      ...this.nothingKnown(n), free: max, limited: max, tripped: max, reach: max, certain: max ?? -Infinity, min,
      maxCauses: max === null ? [{ node: n, missing: `${field}.max` }] : [],
      minCauses: min === null ? [{ node: n, missing: `${field}.min` }] : [],
      assumed: known('max'), assumedLow: known('min'),
    };
  }

  private source(n: PortNode): Signal {
    const { frequencyMHz } = n.port;
    if (frequencyMHz === null) this.report.unknown(n, 'frequencyMHz');
    // A setting for the signal says nothing about a reference with an unknown frequency.
    const set = isReference(n) && frequencyMHz === null ? null : n.unit.settings.frequencyMHz ?? null;
    // A setting outside the range is reported with the settings. It can also belong to another port of the unit.
    const inUse = set && (frequencyMHz === null || isInside(set, frequencyMHz)) ? set : null;
    const s: Signal = {
      ...this.ownLevel(n), bands: [{ source: n.key, range: frequencyMHz, inUse }],
      received: isKind(n.model.kind, 'feed') || n.model.kind === 'antenna',
    };
    return isKind(n.model.kind, 'amplifier') ? this.protect(n, s) : s;
  }

  private throughLink(f: Flow, s: Signal): Signal {
    const loss = f.link.lossDb;
    const assumed = loss === null ? [] : unlessStated({ link: f.link.id }, 'lossDb', f.link.lossBasis);
    const less = (v: number | null) => v === null ? null : v - (loss ?? 0);
    const out = classConflict(f) || isRfIntoIf(f.from.port, f.to.port) || isAmplifiedTooEarly(f, s.amplifiers);
    return {
      ...s, bands: out ? [] : s.bands,
      free: less(s.free), limited: less(s.limited), tripped: less(s.tripped), reach: less(s.reach), certain: loss === null ? -Infinity : s.certain - loss,
      min: loss === null ? null : less(s.min),
      minCauses: loss === null ? [...s.minCauses, { node: f.to, missing: 'lossDb', link: f.link }] : s.minCauses,
      assumed: union([s.assumed, assumed]), assumedLow: union([s.assumedLow, assumed]),
      lossCountedAsZero: loss === null ? [...s.lossCountedAsZero, `link ${f.link.id}`] : s.lossCountedAsZero,
    };
  }

  /** Checks the frequencies that arrive at a port and returns those that go on. */
  private accepted(n: PortNode, bands: Band[], flows: Flow[]): Band[] {
    return this.fitting(n, bands, flows.map((f) => f.link), (b) => ['frequency-range-mismatch', b.inUse ? 'info' : 'warning']);
  }

  /** The bands cut to the range of a port. Those that do not fit at all are reported and left out. */
  private fitting(n: PortNode, bands: Band[], links: Link[], partly: (b: Band) => [FindingCode, Severity]): Band[] {
    const port = n.port.frequencyMHz;
    // Few parts state the frequencies of the signal that a fiber carries.
    if (port === null && isFiber(n)) return bands;
    if (port === null) { if (bands.length) this.report.unknown(n, 'frequencyMHz'); return bands; }
    const wrong = new Map<string, Band[]>();
    const note = (b: Band, code: FindingCode, severity: Severity) => { const k = `${code} ${severity}`; wrong.set(k, [...wrong.get(k) ?? [], b]); };
    const kept = bands.flatMap((b): Band[] => {
      const common = b.range && (isInside(b.range, port) ? b.range : overlap(b.range, port));
      if ((b.inUse && !isInside(b.inUse, port)) || (b.range && !common)) { note(b, 'frequency-range-mismatch', 'error'); return []; }
      if (b.range && common !== b.range) note(b, ...partly(b));
      return [{ ...b, range: common ?? port }];
    });
    for (const [key, of] of wrong) {
      const [code, severity] = key.split(' ') as [FindingCode, Severity];
      const ranges = of.flatMap((b) => b.range ? [b.range] : []), used = of.flatMap((b) => b.inUse ? [b.inUse] : []);
      const signal = hull(ranges.length ? ranges : used), both = overlap(signal, port);
      this.report.add(code, severity, [n], links, {
        signalMHz: signal, portMHz: [...port], overlapMHz: both && [...both], sources: of.map((b) => b.source), ...(used.length > 0 && { inUseMHz: hull(used) }),
      });
    }
    return kept;
  }

  private throughPath(n: PortNode, path: InternalPath, s: Signal): Signal {
    const passive = isKind(n.model.kind, 'passive');
    const amplifier = isKind(n.model.kind, 'amplifier');
    // The light on a fiber says nothing about the level of the signal, so the output after it states its own.
    if (isFiber(this.graph.node(n.unit.id, path.from)!) && !isFiber(n)) {
      const own: Signal = { ...this.ownLevel(n), bands: this.passed(n, path, s.bands), amplifiers: s.amplifiers, positions: s.positions, received: s.received };
      return amplifier ? this.protect(n, own) : own;
    }
    const gain = path.gainDb;
    const up = gain?.max ?? (passive ? 0 : null);
    const most = path.saturationDbm ?? (passive ? null : n.port.levelDbm?.max ?? null);
    const raise = (v: number | null) => {
      const linear = v === null || up === null ? null : v + up;
      return most === null ? linear : linear === null ? most : Math.min(linear, most);
    };
    const free = raise(s.free);
    const atMost = most !== null && free === most;
    const cap = path.saturationDbm !== null ? unlessStated({ port: n.key }, 'saturationDbm', path.basis.saturationDbm) : unlessStated({ port: n.key }, 'levelDbm.max', n.port.levelDbm?.basis);
    // A limit before this stage can keep it below its full power.
    const reach = raise(s.reach);
    // An amplifier can be driven to its full power whatever the plan says about its input. Any other stage needs the level.
    const sure = atMost && amplifier ? most : passive && gain === null ? -Infinity : (s.reach === null ? raise(null) : null) ?? raise(s.certain) ?? -Infinity;
    const certain = Math.min(sure, reach ?? Infinity);
    const gainBasis = gain === null ? [] : unlessStated({ port: n.key }, 'gainDb', path.basis.gainDb);
    const noGain: Cause[] = gain === null ? [{ node: n, missing: 'gainDb' }] : [];
    const lowest = s.min === null || gain === null ? null : s.min + gain.min;
    const out: Signal = {
      ...s,
      bands: this.passed(n, path, s.bands),
      free, limited: raise(s.limited), tripped: raise(s.tripped), reach, certain,
      min: lowest === null || most === null ? lowest : Math.min(lowest, most),
      maxCauses: free !== null ? [] : [...s.maxCauses, ...(passive ? [] : noGain)],
      minCauses: [...s.minCauses, ...noGain],
      via: atMost ? [n.unit.id] : union([s.via, [n.unit.id]]),
      assumed: atMost ? cap : union([s.assumed, gainBasis]), assumedLow: union([s.assumedLow, gainBasis]),
      lossCountedAsZero: atMost && certain === most ? [] : passive && gain === null ? [...s.lossCountedAsZero, `${n.unit.id}:${path.from} to ${path.to}`] : s.lossCountedAsZero,
    };
    return amplifier ? this.protect(n, out) : out;
  }

  /**
   * Applies the output limit and the trip of an amplifier. The limit is the upper stop of the level control, so it does
   * nothing when that is off. When both exist the limit can fail, and the trip then acts. The protections of an amplifier
   * before this one still hold, because they limit what arrives here.
   */
  private protect(n: PortNode, s: Signal): Signal {
    const limit = outputLimit(n.unit), trip = n.unit.settings.tripDbm ?? null;
    const protections: Protection[] = [...(limit === null ? [] : ['outputLimitDbm' as const]), ...(trip === null ? [] : ['tripDbm' as const])];
    const cap = (v: number | null, at: number | null) => at === null ? v : v === null ? at : Math.min(v, at);
    const stop = trip ?? limit, reach = cap(s.reach, stop);
    // Of a level that is not known, only what the protection lets through is known.
    const certain = stop === null ? s.certain : s.reach === null ? stop : Math.min(s.certain, stop);
    return {
      ...s, received: false, limited: cap(s.limited, limit), tripped: cap(s.tripped, trip), reach, certain, min: s.min === null ? null : cap(s.min, limit),
      amplifiers: s.protections.length ? union([s.amplifiers, [n.unit.id]]) : [n.unit.id], protections: union([s.protections, protections]),
      assumedProtection: union([s.assumedProtection, protections.flatMap((p) => unlessStated({ unit: n.unit.id }, p, n.unit.settingsBasis[p]))]),
    };
  }

  /** The frequencies after an internal path: converted, and cut to what the output passes. */
  private passed(n: PortNode, path: InternalPath, bands: Band[]): Band[] {
    if (!bands.length) return [];
    const convert = this.conversion(n, path);
    if (convert === 'wrong') return [];
    const out = bands.map((b): Band => ({ ...b, range: b.range && convert && exact(convert(b.range)), inUse: b.inUse && convert && exact(convert(b.inUse)) }));
    // A filter is there to cut frequencies off. A converter that does it can have the wrong oscillator frequency.
    return this.fitting(n, out, [], (b) => ['frequency-range-clipped', convert === unchanged || b.inUse ? 'info' : 'warning']);
  }

  /** What a path does to frequencies: null when that is not known, `wrong` for an oscillator setting that is reported elsewhere. */
  private conversion(n: PortNode, path: InternalPath): ((r: Range) => Range) | null | 'wrong' {
    const { kind, offsetMHz, inverting } = n.model;
    if (isKind(kind, 'translator')) {
      if (offsetMHz === null) { this.report.unknown(n, 'offsetMHz'); return null; }
      return (r) => [r[0] - offsetMHz, r[1] - offsetMHz];
    }
    const up = isKind(kind, 'upconverter');
    const from = this.graph.node(n.unit.id, path.from)!;
    // A monitor port of a converter can give the input again. A fiber on a converter carries the intermediate frequency.
    const isIf = (p: PortNode) => p.port.signalClass === 'IF' || isFiber(p);
    if (!(up || isKind(kind, 'downconverter')) || isIf(from) === isIf(n)) return unchanged;
    const lo = oscillator(n);
    if (lo === 'wrong') return 'wrong';
    if (lo === null) this.report.unknown(n, 'loMHz');
    if (inverting === null) this.report.unknown(n, 'inverting');
    if (lo === null || inverting === null) return null;
    if (inverting) return (r) => [lo - r[1], lo - r[0]];
    return up ? (r) => [lo + r[0], lo + r[1]] : (r) => [r[0] - lo, r[1] - lo];
  }
}
