import { findProduct } from '@klgs/equipment/hardware/products';
import { FORMAT, SIGNAL_CLASSES } from './types';
import type { Basis, DcRole, InternalPath, LevelRange, Link, MainsRole, Model, ModeledOn, Port, PortRef, PowerRating, Range, StationPlan, Unit } from './types';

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
/** An object with these fields and no others, so that a misspelt field is not lost. */
export function record(v: unknown, at: string, ...fields: string[]): Obj {
  const o = object(v, at);
  for (const k of Object.keys(o)) if (!fields.includes(k)) fail(at === 'plan' ? k : `${at}.${k}`, 'is not a field of the format');
  return o;
}
export function text(v: unknown, at: string): string {
  return typeof v === 'string' && v !== '' ? v : fail(at, 'must be text');
}
/** The name of a unit, port or model. Findings write `unit:port`, so a name has no colon. */
export function id(v: unknown, at: string): string {
  return /[:\p{Cc}]|^__proto__$/u.test(text(v, at)) ? fail(at, 'must not be __proto__ or have a colon or a control character') : v as string;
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
const signalClass = oneOf(...SIGNAL_CLASSES);
const bases = (v: unknown, at: string, ...fields: string[]) =>
  Object.fromEntries(Object.entries(maybe(v, at, (x, p) => record(x, p, ...fields)) ?? {}).map(([k, b]) => [k, basis(b, `${at}.${k}`)]));

function range(v: unknown, at: string): Range {
  const r = list(v, at, atLeastZero);
  return r.length === 2 && r[0]! <= r[1]! ? [r[0]!, r[1]!] : fail(at, 'must be the lower and the upper end');
}

function level(v: unknown, at: string): LevelRange {
  const o = record(v, at, 'min', 'max', 'nominal', 'basis');
  const [min, max, nominal] = (['min', 'max', 'nominal'] as const).map((k) => maybe(o[k], `${at}.${k}`, number));
  if (min! !== null && max! !== null && min! > max!) fail(at, 'has min above max');
  return { min: min!, max: max!, nominal: nominal!, basis: maybe(o.basis, `${at}.basis`, basis) ?? 'not-stated' };
}

function dc(v: unknown, at: string): DcRole {
  const o = record(v, at, 'role', 'volts', 'minV', 'maxV', 'amps');
  return {
    role: oneOf('supplies', 'needs', 'blocks', 'forbidden')(o.role, `${at}.role`),
    volts: maybe(o.volts, `${at}.volts`, number), minV: maybe(o.minV, `${at}.minV`, number), maxV: maybe(o.maxV, `${at}.maxV`, number),
    ...(o.amps != null && { amps: atLeastZero(o.amps, `${at}.amps`) }),
  };
}

function rating(v: unknown, at: string): PowerRating {
  const o = record(v, at, 'watts', 'kind', 'seconds', 'basis');
  const kind = oneOf('cw', 'peak', 'time-limited', 'not-stated')(o.kind, `${at}.kind`);
  if (o.seconds != null && kind !== 'time-limited') fail(`${at}.seconds`, 'is only for a time-limited rating');
  return {
    watts: maybe(o.watts, `${at}.watts`, positive),
    kind,
    ...(o.seconds != null && { seconds: positive(o.seconds, `${at}.seconds`) }),
    basis: basis(o.basis, `${at}.basis`),
  };
}

function mains(v: unknown, at: string): MainsRole {
  const o = record(v, at, 'role', 'volts', 'minV', 'maxV', 'watts', 'wattsKind');
  if (o.wattsKind != null && o.watts == null) fail(`${at}.wattsKind`, 'is for a port with watts');
  return {
    role: oneOf('supplies', 'needs')(o.role, `${at}.role`),
    volts: maybe(o.volts, `${at}.volts`, positive), minV: maybe(o.minV, `${at}.minV`, positive), maxV: maybe(o.maxV, `${at}.maxV`, positive),
    ...(o.watts != null && { watts: atLeastZero(o.watts, `${at}.watts`) }),
    ...(o.wattsKind != null && { wattsKind: oneOf('typical', 'maximum')(o.wattsKind, `${at}.wattsKind`) }),
  };
}

function port(v: unknown, at: string): Port {
  const o = record(v, at, 'id', 'connector', 'gender', 'signalClass', 'acceptsAlso', 'direction', 'impedanceOhm', 'frequencyMHz', 'levelDbm',
    'transmitDbm', 'damageDbm', 'damageBasis', 'dc', 'mains', 'ref10MHz', 'powerRating', 'required', 'multipleLinks', 'notes');
  return {
    ...o,
    id: id(o.id, `${at}.id`),
    connector: maybe(o.connector, `${at}.connector`, text),
    gender: maybe(o.gender, `${at}.gender`, gender),
    signalClass: maybe(o.signalClass, `${at}.signalClass`, signalClass),
    acceptsAlso: maybe(o.acceptsAlso, `${at}.acceptsAlso`, (x, p) => list(x, p, signalClass)) ?? [],
    direction: maybe(o.direction, `${at}.direction`, oneOf('in', 'out', 'bidirectional')),
    impedanceOhm: maybe(o.impedanceOhm, `${at}.impedanceOhm`, positive),
    frequencyMHz: maybe(o.frequencyMHz, `${at}.frequencyMHz`, range),
    levelDbm: maybe(o.levelDbm, `${at}.levelDbm`, level),
    ...(o.transmitDbm != null && { transmitDbm: level(o.transmitDbm, `${at}.transmitDbm`) }),
    damageDbm: maybe(o.damageDbm, `${at}.damageDbm`, number),
    damageBasis: maybe(o.damageBasis, `${at}.damageBasis`, basis) ?? 'not-stated',
    dc: maybe(o.dc, `${at}.dc`, dc),
    ...(o.mains != null && { mains: mains(o.mains, `${at}.mains`) }),
    ref10MHz: maybe(o.ref10MHz, `${at}.ref10MHz`, oneOf('supplies', 'needs', 'none')),
    powerRating: maybe(o.powerRating, `${at}.powerRating`, rating),
    required: maybe(o.required, `${at}.required`, flag) ?? false,
    multipleLinks: maybe(o.multipleLinks, `${at}.multipleLinks`, flag) ?? false,
  };
}

const PATH_VALUES = ['gainDb', 'ratedOutputDbm', 'p1dbDbm', 'saturationDbm'];

function path(v: unknown, at: string): InternalPath {
  const o = record(v, at, 'from', 'to', 'position', 'carries', 'dc', 'fuseA', 'basis', 'notes', ...PATH_VALUES);
  const gainDb = maybe(o.gainDb, `${at}.gainDb`, (x, p) => {
    const g = record(x, p, 'min', 'max');
    const min = number(g.min, `${p}.min`), max = number(g.max, `${p}.max`);
    return min <= max ? { min, max } : fail(p, 'has min above max');
  });
  const carries = maybe(o.carries, `${at}.carries`, (x, p) => list(x, p, oneOf('dc', '10MHz')));
  if (carries && !carries.length) fail(`${at}.carries`, 'must name what the path carries');
  const passesDc = maybe(o.dc, `${at}.dc`, oneOf('passes', 'blocks'));
  if (carries && passesDc) fail(`${at}.dc`, 'is for a signal path, and this path has carries');
  if (o.fuseA != null) {
    if (!carries?.includes('dc')) fail(`${at}.fuseA`, 'is for a path that carries dc');
    positive(o.fuseA, `${at}.fuseA`);
  }
  return {
    ...o,
    from: id(o.from, `${at}.from`),
    to: id(o.to, `${at}.to`),
    gainDb,
    position: maybe(o.position, `${at}.position`, text),
    carries,
    dc: passesDc,
    ratedOutputDbm: maybe(o.ratedOutputDbm, `${at}.ratedOutputDbm`, number),
    p1dbDbm: maybe(o.p1dbDbm, `${at}.p1dbDbm`, number),
    saturationDbm: maybe(o.saturationDbm, `${at}.saturationDbm`, number),
    basis: bases(o.basis, `${at}.basis`, ...PATH_VALUES),
  };
}

/** Two paths between the same ports would add their powers. By switch position there can be one for each. */
function differentPaths(paths: InternalPath[], at: string): void {
  const carries = (p: InternalPath): string[] => p.carries ?? ['signal'];
  paths.forEach((p, i) => {
    const twin = paths.slice(0, i).some((q) => q.from === p.from && q.to === p.to && (q.position === p.position || q.position === null || p.position === null)
      && carries(q).some((c) => carries(p).includes(c)));
    if (twin) fail(`${at}[${i}]`, `is a second path from "${p.from}" to "${p.to}"`);
  });
}

/** `makerless`: the model follows a record without a maker, so there is no maker and product to name. */
function modeledOn(v: unknown, at: string, makerless: boolean): ModeledOn {
  const o = record(v, at, 'maker', 'product', 'document', 'differs');
  const name = (x: unknown, p: string) => makerless ? maybe(x, p, text) : text(x, p);
  return {
    ...o,
    maker: name(o.maker, `${at}.maker`),
    product: name(o.product, `${at}.product`),
    document: maybe(o.document, `${at}.document`, text),
    differs: maybe(o.differs, `${at}.differs`, text),
  };
}

/** The entries of the product, each with the fields that the station states for it, and after them the station's own. */
function overlay(base: unknown[], own: unknown, at: string, keys: string[]): unknown[] {
  // Absent and null are the same, and the order in a list such as `carries` does not matter.
  const keyOf = (x: Obj) => JSON.stringify(keys.map((k) => { const v = x[k]; return Array.isArray(v) ? [...v].sort() : v ?? null; }));
  const stated = new Map<string, Obj>();
  for (const x of maybe(own, at, (v, p) => list(v, p, object)) ?? []) {
    if (stated.has(keyOf(x))) fail(at, `has "${keys.flatMap((k) => x[k] ?? []).join(' ')}" twice`);
    stated.set(keyOf(x), x);
  }
  const known = new Set((base as Obj[]).map(keyOf));
  const taken = new Set<Obj>();
  const merged = (base as Obj[]).map((b) => {
    // As in `differentPaths`, a path without a position is the same path as one with a position: the station names it.
    const x = stated.get(keyOf(b)) ?? (keys.includes('position') && b.position == null
      ? [...stated].find(([k, v]) => !known.has(k) && !taken.has(v) && keyOf({ ...v, position: null }) === keyOf(b))?.[1] : undefined);
    if (x) taken.add(x);
    if (!x) return structuredClone(b);
    const out: Obj = { ...structuredClone(b), ...x };
    // A basis of the record is for its own value. A value that the station states without one is not stated by the record.
    if (x.damageDbm !== undefined && x.damageBasis === undefined) delete out.damageBasis;
    // The basis of a path is stated per value, so one new value leaves the basis of the others.
    if (b.basis !== undefined) {
      const kept = Object.entries(object(b.basis, at)).filter(([k]) => x[k] === undefined);
      out.basis = { ...Object.fromEntries(kept), ...maybe(x.basis, `${at}.basis`, object) };
    }
    return out;
  });
  return [...merged, ...[...stated.values()].filter((x) => !taken.has(x))];
}

/**
 * A model that follows a product record, as a whole model. The station states what differs; the maker, name and
 * documents are those of the record. A whole model that was read before reads the same again.
 */
function followed(o: Obj, at: string): Obj {
  if (o.product === undefined) return o;
  const found = findProduct(text(o.product, `${at}.product`)) ?? fail(`${at}.product`, `"${o.product}" is not a known product`);
  const said = maybe(o.modeledOn, `${at}.modeledOn`, (x, p) => record(x, p, 'maker', 'product', 'document', 'differs')) ?? {};
  const from: Obj = { ...(found.maker !== null && { maker: found.maker, product: found.name }), ...(found.document && { document: found.document }) };
  for (const k of ['maker', 'product', 'document']) if (said[k] != null && said[k] !== from[k]) fail(`${at}.modeledOn.${k}`, 'comes from the product record');
  const base = found.model as unknown as Obj & { ports: unknown[]; paths: unknown[] };
  return {
    ...structuredClone(base),
    ...o,
    ports: overlay(base.ports, o.ports, `${at}.ports`, ['id']),
    paths: overlay(base.paths, o.paths, `${at}.paths`, ['from', 'to', 'position', 'carries']),
    // A record without a maker names no product to follow, but the station can still say what differs.
    modeledOn: found.maker === null && said.differs == null ? null : { ...(found.maker === null && { maker: null, product: null }), ...from, ...(said.differs != null && { differs: said.differs }) },
  };
}

function model(v: unknown, at: string): Model {
  const o = followed(record(v, at, 'product', 'kind', 'ports', 'paths', 'loMHz', 'loOptionsMHz', 'inverting', 'offsetMHz', 'modeledOn', 'notes'), at);
  const ports = list(o.ports, `${at}.ports`, port);
  unique(ports.map((p) => p.id), `${at}.ports`);
  const paths = maybe(o.paths, `${at}.paths`, (x, p) => list(x, p, path)) ?? [];
  differentPaths(paths, `${at}.paths`);
  const sends = ports.findIndex((p) => p.transmitDbm);
  if (sends >= 0 && o.kind !== 'transceiver') fail(`${at}.ports[${sends}].transmitDbm`, 'is only for a transceiver');
  return {
    ...(o as { product?: string }),
    kind: maybe(o.kind, `${at}.kind`, text),
    ports,
    paths,
    loMHz: maybe(o.loMHz, `${at}.loMHz`, positive),
    loOptionsMHz: maybe(o.loOptionsMHz, `${at}.loOptionsMHz`, (x, p) => list(x, p, positive)),
    inverting: maybe(o.inverting, `${at}.inverting`, flag),
    offsetMHz: maybe(o.offsetMHz, `${at}.offsetMHz`, number),
    modeledOn: maybe(o.modeledOn, `${at}.modeledOn`, (x, p) => modeledOn(x, p, o.product !== undefined && findProduct(o.product as string)!.maker === null)),
  };
}

const NUMBER_SETTINGS = ['gainDb', 'loMHz', 'powerDbm', 'outputLimitDbm', 'tripDbm'];

const OTHER_SETTINGS = { position: text, role: text, frequencyMHz: range, levelControl: flag };
const SETTINGS = [...NUMBER_SETTINGS, ...Object.keys(OTHER_SETTINGS)];

function unit(v: unknown, at: string): Unit {
  const o = record(v, at, 'id', 'model', 'settings', 'settingsBasis', 'requiredPorts', 'mustWorkWithAmplifierOff', 'notes');
  const settings = maybe(o.settings, `${at}.settings`, (x, p) => record(x, p, ...SETTINGS)) ?? {};
  for (const [k, s] of Object.entries(settings)) maybe<unknown>(s, `${at}.settings.${k}`, OTHER_SETTINGS[k as keyof typeof OTHER_SETTINGS] ?? number);
  return {
    ...o,
    id: id(o.id, `${at}.id`),
    model: id(o.model, `${at}.model`),
    settings: settings as Unit['settings'],
    settingsBasis: bases(o.settingsBasis, `${at}.settingsBasis`, ...SETTINGS),
    requiredPorts: maybe(o.requiredPorts, `${at}.requiredPorts`, (x, p) => list(x, p, id)) ?? [],
    mustWorkWithAmplifierOff: maybe(o.mustWorkWithAmplifierOff, `${at}.mustWorkWithAmplifierOff`, flag) ?? false,
  };
}

function ref(v: unknown, at: string, ...more: string[]): PortRef {
  const o = record(v, at, 'unit', 'port', ...more);
  return { unit: id(o.unit, `${at}.unit`), port: id(o.port, `${at}.port`) };
}

function link(v: unknown, at: string): Link {
  const o = record(v, at, 'id', 'from', 'to', 'signalClass', 'cable', 'lengthM', 'lossDb', 'lossBasis', 'bidirectional', 'connectors', 'genders', 'notes');
  const ends = <T>(key: string, item: (v: unknown, at: string) => T) => {
    const e = maybe(o[key], `${at}.${key}`, (x, p) => record(x, p, 'from', 'to')) ?? {};
    return { from: maybe(e.from, `${at}.${key}.from`, item), to: maybe(e.to, `${at}.${key}.to`, item) };
  };
  return {
    ...o,
    id: text(o.id, `${at}.id`),
    from: ref(o.from, `${at}.from`),
    to: ref(o.to, `${at}.to`),
    signalClass: maybe(o.signalClass, `${at}.signalClass`, signalClass),
    cable: maybe(o.cable, `${at}.cable`, text),
    lengthM: maybe(o.lengthM, `${at}.lengthM`, atLeastZero),
    lossDb: maybe(o.lossDb, `${at}.lossDb`, atLeastZero),
    lossBasis: maybe(o.lossBasis, `${at}.lossBasis`, basis) ?? 'not-stated',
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
  checkFormat(object(json, 'plan'));
  const o = record(json, 'plan', 'format', 'station', 'models', 'units', 'links', 'open', 'feeds', 'redundancy', 'requiredLinks', 'notes');
  const plan: StationPlan = {
    ...o,
    format: FORMAT,
    station: text(o.station, 'station'),
    models: Object.fromEntries(Object.entries(object(o.models, 'models')).map(([name, m]) => [id(name, `models.${name}`), model(m, `models.${name}`)])),
    units: list(o.units, 'units', unit),
    links: list(o.links, 'links', link),
    open: maybe(o.open, 'open', (x, p) => list(x, p, (e, at) => ({ ...ref(e, at, 'declared'), declared: maybe(object(e, at).declared, `${at}.declared`, flag) ?? false }))) ?? [],
    feeds: maybe(o.feeds, 'feeds', (x, p) => list(x, p, (e, at) => {
      const f = record(e, at, 'id', 'kind', 'source', 'consumers', 'links');
      return {
        id: text(f.id, `${at}.id`), kind: text(f.kind, `${at}.kind`), source: text(f.source, `${at}.source`),
        consumers: list(f.consumers, `${at}.consumers`, text), links: list(f.links, `${at}.links`, text),
      };
    })) ?? [],
    redundancy: maybe(o.redundancy, 'redundancy', (x, p) => list(x, p, (e, at) => {
      const r = record(e, at, 'role', 'primary', 'backup');
      return { role: text(r.role, `${at}.role`), primary: text(r.primary, `${at}.primary`), backup: text(r.backup, `${at}.backup`) };
    })) ?? [],
    requiredLinks: maybe(o.requiredLinks, 'requiredLinks', (x, p) => list(x, p, (e, at) => {
      const r = record(e, at, 'from', 'to', 'reason');
      return { from: ref(r.from, `${at}.from`), to: ref(r.to, `${at}.to`), reason: text(r.reason, `${at}.reason`) };
    })) ?? [],
  };
  unique(plan.units.map((u) => u.id), 'units');
  unique(plan.links.map((l) => l.id), 'links');
  return plan;
}

export interface UnknownReference {
  /** Where the reference stands, for example `links[3].from`. */
  field: string;
  what: 'unit' | 'model' | 'port' | 'link';
  /** The name that does not exist. A port is `unit:port`, or `model:port` for an internal path. */
  name: string;
  link?: string;
}

/** Finds references to units, models, ports and links that do not exist. */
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
  plan.requiredLinks.forEach((r, i) => { for (const end of ['from', 'to'] as const) portRef(r[end], `requiredLinks[${i}].${end}`); });
  const links = new Set(plan.links.map((l) => l.id));
  plan.feeds.forEach((f, i) => {
    for (const id of [f.source, ...f.consumers]) unitRef(id, `feeds[${i}]`);
    f.links.forEach((id, j) => { if (!links.has(id)) out.push({ field: `feeds[${i}].links[${j}]`, what: 'link', name: id }); });
  });
  plan.redundancy.forEach((r, i) => { unitRef(r.primary, `redundancy[${i}].primary`); unitRef(r.backup, `redundancy[${i}].backup`); });
  return out;
}
