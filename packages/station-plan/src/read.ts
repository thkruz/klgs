import { FORMAT } from './types';
import type { Basis, DcRole, InternalPath, LevelRange, Link, Model, Port, PortRef, PowerRating, Range, StationPlan, Unit } from './types';

/** A description or patch that breaks the format. `field` is the place of the wrong value, for example `models.pad.ports[0].gender`. */
export class StationPlanError extends Error {
  override name = 'StationPlanError';
  constructor(readonly field: string, readonly reason: string) { super(`${field}: ${reason}`); }
}

type Obj = Record<string, unknown>;

function fail(field: string, reason: string): never { throw new StationPlanError(field, reason); }

export function object(v: unknown, at: string): Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Obj : fail(at, 'must be an object');
}
export function text(v: unknown, at: string): string {
  return typeof v === 'string' && v !== '' ? v : fail(at, 'must be text');
}
function number(v: unknown, at: string): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fail(at, 'must be a number');
}
function positive(v: unknown, at: string): number {
  return number(v, at) > 0 ? v as number : fail(at, 'must be more than 0');
}
function atLeastZero(v: unknown, at: string): number {
  return number(v, at) >= 0 ? v as number : fail(at, 'must not be negative');
}
function flag(v: unknown, at: string): boolean {
  return typeof v === 'boolean' ? v : fail(at, 'must be true or false');
}
export function list<T>(v: unknown, at: string, item: (v: unknown, at: string) => T): T[] {
  return Array.isArray(v) ? v.map((x, i) => item(x, `${at}[${i}]`)) : fail(at, 'must be a list');
}
const oneOf = <T extends string>(...allowed: T[]) => (v: unknown, at: string): T =>
  allowed.includes(v as T) ? v as T : fail(at, `must be one of ${allowed.join(', ')}`);
/** Absent and null both mean unknown. */
function maybe<T>(v: unknown, at: string, item: (v: unknown, at: string) => T): T | null {
  return v === undefined || v === null ? null : item(v, at);
}
function unique(ids: string[], at: string): void {
  const seen = new Set<string>();
  for (const id of ids) seen.has(id) ? fail(at, `has "${id}" twice`) : seen.add(id);
}

const basis = oneOf<Basis>('stated', 'assumed', 'not-stated');
const gender = oneOf('male', 'female');

function range(v: unknown, at: string): Range {
  const r = list(v, at, atLeastZero);
  return r.length === 2 && r[0]! <= r[1]! ? [r[0]!, r[1]!] : fail(at, 'must be the lower and the upper end');
}

function level(v: unknown, at: string): LevelRange {
  const o = object(v, at);
  const [min, max, nominal] = (['min', 'max', 'nominal'] as const).map((k) => maybe(o[k], `${at}.${k}`, number));
  if (min! !== null && max! !== null && min! > max!) fail(at, 'has min above max');
  return { min: min!, max: max!, nominal: nominal!, basis: maybe(o.basis, `${at}.basis`, basis) ?? 'not-stated' };
}

function dc(v: unknown, at: string): DcRole {
  const o = object(v, at);
  return {
    role: oneOf('supplies', 'needs', 'blocks', 'forbidden')(o.role, `${at}.role`),
    volts: maybe(o.volts, `${at}.volts`, number), minV: maybe(o.minV, `${at}.minV`, number), maxV: maybe(o.maxV, `${at}.maxV`, number),
  };
}

function rating(v: unknown, at: string): PowerRating {
  const o = object(v, at);
  return {
    watts: maybe(o.watts, `${at}.watts`, positive),
    kind: oneOf('cw', 'peak', 'not-stated')(o.kind, `${at}.kind`),
    basis: basis(o.basis, `${at}.basis`),
  };
}

function port(v: unknown, at: string): Port {
  const o = object(v, at);
  return {
    ...o,
    id: text(o.id, `${at}.id`),
    connector: maybe(o.connector, `${at}.connector`, text),
    gender: maybe(o.gender, `${at}.gender`, gender),
    signalClass: maybe(o.signalClass, `${at}.signalClass`, text),
    acceptsAlso: maybe(o.acceptsAlso, `${at}.acceptsAlso`, (x, p) => list(x, p, text)) ?? [],
    direction: maybe(o.direction, `${at}.direction`, oneOf('in', 'out', 'bidirectional')),
    impedanceOhm: maybe(o.impedanceOhm, `${at}.impedanceOhm`, positive),
    frequencyMHz: maybe(o.frequencyMHz, `${at}.frequencyMHz`, range),
    levelDbm: maybe(o.levelDbm, `${at}.levelDbm`, level),
    damageDbm: maybe(o.damageDbm, `${at}.damageDbm`, number),
    damageBasis: maybe(o.damageBasis, `${at}.damageBasis`, basis) ?? 'not-stated',
    dc: maybe(o.dc, `${at}.dc`, dc),
    ref10MHz: maybe(o.ref10MHz, `${at}.ref10MHz`, oneOf('supplies', 'needs')),
    powerRating: maybe(o.powerRating, `${at}.powerRating`, rating),
    required: maybe(o.required, `${at}.required`, flag) ?? false,
    multipleLinks: maybe(o.multipleLinks, `${at}.multipleLinks`, flag) ?? false,
  };
}

function path(v: unknown, at: string): InternalPath {
  const o = object(v, at);
  const gainDb = maybe(o.gainDb, `${at}.gainDb`, (x, p) => {
    const g = object(x, p);
    const min = number(g.min, `${p}.min`), max = number(g.max, `${p}.max`);
    return min <= max ? { min, max } : fail(p, 'has min above max');
  });
  const bases = maybe(o.basis, `${at}.basis`, object) ?? {};
  return {
    ...o,
    from: text(o.from, `${at}.from`),
    to: text(o.to, `${at}.to`),
    gainDb,
    position: maybe(o.position, `${at}.position`, text),
    carries: maybe(o.carries, `${at}.carries`, (x, p) => list(x, p, text)),
    ratedOutputDbm: maybe(o.ratedOutputDbm, `${at}.ratedOutputDbm`, number),
    p1dbDbm: maybe(o.p1dbDbm, `${at}.p1dbDbm`, number),
    saturationDbm: maybe(o.saturationDbm, `${at}.saturationDbm`, number),
    basis: Object.fromEntries(Object.entries(bases).map(([k, b]) => [k, basis(b, `${at}.basis.${k}`)])),
  };
}

function model(v: unknown, at: string): Model {
  const o = object(v, at);
  const ports = list(o.ports, `${at}.ports`, port);
  unique(ports.map((p) => p.id), `${at}.ports`);
  return {
    ...o,
    kind: maybe(o.kind, `${at}.kind`, text),
    ports,
    paths: maybe(o.paths, `${at}.paths`, (x, p) => list(x, p, path)) ?? [],
    loMHz: maybe(o.loMHz, `${at}.loMHz`, positive),
    loOptionsMHz: maybe(o.loOptionsMHz, `${at}.loOptionsMHz`, (x, p) => list(x, p, positive)),
    inverting: maybe(o.inverting, `${at}.inverting`, flag),
    offsetMHz: maybe(o.offsetMHz, `${at}.offsetMHz`, number),
  };
}

const NUMBER_SETTINGS = ['gainDb', 'loMHz', 'powerDbm', 'outputLimitDbm', 'tripDbm'];

function unit(v: unknown, at: string): Unit {
  const o = object(v, at);
  const settings = maybe(o.settings, `${at}.settings`, object) ?? {};
  for (const [k, s] of Object.entries(settings)) {
    if (NUMBER_SETTINGS.includes(k)) maybe(s, `${at}.settings.${k}`, number);
    else if (k === 'position' || k === 'role') maybe(s, `${at}.settings.${k}`, text);
    else if (s !== null && !['string', 'number', 'boolean'].includes(typeof s)) fail(`${at}.settings.${k}`, 'must be text, a number, true, false or null');
  }
  return {
    ...o,
    id: text(o.id, `${at}.id`),
    model: text(o.model, `${at}.model`),
    settings: settings as Unit['settings'],
    requiredPorts: maybe(o.requiredPorts, `${at}.requiredPorts`, (x, p) => list(x, p, text)) ?? [],
  };
}

function ref(v: unknown, at: string): PortRef {
  const o = object(v, at);
  return { unit: text(o.unit, `${at}.unit`), port: text(o.port, `${at}.port`) };
}

function link(v: unknown, at: string): Link {
  const o = object(v, at);
  const ends = <T>(key: string, item: (v: unknown, at: string) => T) => {
    const e = maybe(o[key], `${at}.${key}`, object) ?? {};
    return { from: maybe(e.from, `${at}.${key}.from`, item), to: maybe(e.to, `${at}.${key}.to`, item) };
  };
  return {
    ...o,
    id: text(o.id, `${at}.id`),
    from: ref(o.from, `${at}.from`),
    to: ref(o.to, `${at}.to`),
    signalClass: maybe(o.signalClass, `${at}.signalClass`, text),
    cable: maybe(o.cable, `${at}.cable`, text),
    lengthM: maybe(o.lengthM, `${at}.lengthM`, atLeastZero),
    lossDb: maybe(o.lossDb, `${at}.lossDb`, atLeastZero),
    bidirectional: maybe(o.bidirectional, `${at}.bidirectional`, flag) ?? false,
    connectors: ends('connectors', text),
    genders: ends('genders', gender),
  };
}

export function checkFormat(o: Obj): void {
  if (o.format !== FORMAT) fail('format', `must be ${FORMAT}`);
}

/**
 * Reads a description, or throws a `StationPlanError` that names the wrong field.
 * A reference to a unit, model or port that does not exist is not an error here: see `findUnknownReferences`.
 */
export function readStationPlan(json: unknown): StationPlan {
  const o = object(json, 'plan');
  checkFormat(o);
  const plan: StationPlan = {
    ...o,
    format: FORMAT,
    station: text(o.station, 'station'),
    models: Object.fromEntries(Object.entries(object(o.models, 'models')).map(([id, m]) => [id, model(m, `models.${id}`)])),
    units: list(o.units, 'units', unit),
    links: list(o.links, 'links', link),
    open: maybe(o.open, 'open', (x, p) => list(x, p, (e, at) => ({ ...ref(e, at), declared: maybe(object(e, at).declared, `${at}.declared`, flag) ?? false }))) ?? [],
    feeds: maybe(o.feeds, 'feeds', (x, p) => list(x, p, (e, at) => {
      const f = object(e, at);
      return {
        id: text(f.id, `${at}.id`), kind: text(f.kind, `${at}.kind`), source: text(f.source, `${at}.source`),
        consumers: list(f.consumers, `${at}.consumers`, text), links: list(f.links, `${at}.links`, text),
      };
    })) ?? [],
    redundancy: maybe(o.redundancy, 'redundancy', (x, p) => list(x, p, (e, at) => {
      const r = object(e, at);
      return { role: text(r.role, `${at}.role`), primary: text(r.primary, `${at}.primary`), backup: text(r.backup, `${at}.backup`) };
    })) ?? [],
  };
  unique(plan.units.map((u) => u.id), 'units');
  unique(plan.links.map((l) => l.id), 'links');
  return plan;
}

export interface UnknownReference {
  /** Where the reference stands, for example `links[3].from`. */
  field: string;
  what: 'unit' | 'model' | 'port';
  /** The name that does not exist. A port is `unit:port`, or `model:port` for an internal path. */
  name: string;
  link?: string;
}

/** Finds references to units, models and ports that do not exist. Links named in `feeds` are not compared. */
export function findUnknownReferences(plan: StationPlan): UnknownReference[] {
  const units = new Map(plan.units.map((u) => [u.id, u]));
  const models = new Map(Object.entries(plan.models));
  const out: UnknownReference[] = [];
  const hasPort = (m: Model, port: string) => m.ports.some((p) => p.id === port);
  const unitRef = (id: string, field: string, link?: string) => {
    if (!units.has(id)) out.push({ field, what: 'unit', name: id, ...(link !== undefined && { link }) });
  };
  const portRef = (r: PortRef, field: string, link?: string) => {
    unitRef(r.unit, field, link);
    const m = models.get(units.get(r.unit)?.model ?? '');
    if (m && !hasPort(m, r.port)) out.push({ field, what: 'port', name: `${r.unit}:${r.port}`, ...(link !== undefined && { link }) });
  };
  for (const [id, m] of models) m.paths.forEach((p, i) => {
    for (const end of ['from', 'to'] as const) if (!hasPort(m, p[end])) out.push({ field: `models.${id}.paths[${i}].${end}`, what: 'port', name: `${id}:${p[end]}` });
  });
  plan.units.forEach((u, i) => {
    if (!models.has(u.model)) out.push({ field: `units[${i}].model`, what: 'model', name: u.model });
    u.requiredPorts.forEach((port, j) => portRef({ unit: u.id, port }, `units[${i}].requiredPorts[${j}]`));
  });
  plan.links.forEach((l, i) => { for (const end of ['from', 'to'] as const) portRef(l[end], `links[${i}].${end}`, l.id); });
  plan.open.forEach((o, i) => portRef(o, `open[${i}]`));
  plan.feeds.forEach((f, i) => { for (const id of [f.source, ...f.consumers]) unitRef(id, `feeds[${i}]`); });
  plan.redundancy.forEach((r, i) => { unitRef(r.primary, `redundancy[${i}].primary`); unitRef(r.backup, `redundancy[${i}].backup`); });
  return out;
}
