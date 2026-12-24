import { readStationPlan, type Model } from '@klgs/station-plan';
import { FORMAT, type Fact, type Origin, type Product } from './types';

/** A product that breaks the format. `field` is the place of the wrong value. */
export class HardwareError extends Error {
  override name = 'HardwareError';
  constructor(readonly field: string, readonly reason: string) { super(`${field}: ${reason}`); }
}
function fail(field: string, reason: string): never { throw new HardwareError(field, reason); }

type Obj = Record<string, unknown>;
type Check = (v: unknown, at: string) => void;

/** An object with these fields and no others. A field whose name ends with a question mark can be left out. */
function record(v: unknown, at: string, fields: Record<string, Check>): Obj {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) fail(at, 'must be an object');
  const o = v as Obj;
  const names = Object.keys(fields).map((f) => f.replace('?', ''));
  for (const k of Object.keys(o)) if (!names.includes(k)) fail(`${at}.${k}`, 'is not a field of the format');
  for (const [f, check] of Object.entries(fields)) {
    const k = f.replace('?', '');
    if (k in o) check(o[k], `${at}.${k}`);
    else if (!f.endsWith('?')) fail(`${at}.${k}`, 'is missing');
  }
  return o;
}
const text: Check = (v, at) => { if (typeof v !== 'string' || !v.trim()) fail(at, 'must be text'); };
const flag: Check = (v, at) => { if (typeof v !== 'boolean') fail(at, 'must be true or false'); };
const matches = (pattern: RegExp, what: string): Check => (v, at) => { if (typeof v !== 'string' || !pattern.test(v)) fail(at, `must be ${what}`); };
const oneOf = (...allowed: string[]): Check => (v, at) => { if (!allowed.includes(v as string)) fail(at, `must be one of ${allowed.join(', ')}`); };
const atLeast = (low: number): Check => (v, at) => { if (typeof v !== 'number' || !Number.isFinite(v) || v < low) fail(at, `must be a number of at least ${low}`); };
const orNull = (check: Check): Check => (v, at) => { if (v !== null) check(v, at); };
const list = (item: Check): Check => (v, at) => {
  if (!Array.isArray(v) || !v.length) fail(at, 'must be a list with something in it');
  v.forEach((x, i) => item(x, `${at}[${i}]`));
};
const ordered = (low: string, high: string): Check => (v, at) => { if ((v as any)[low] > (v as any)[high]) fail(at, `has ${low} above ${high}`); };
const both = (...checks: Check[]): Check => (v, at) => checks.forEach((c) => c(v, at));
const hexId = matches(/^[0-9a-f]{4}$/, 'four hexadecimal digits in lower case');
const range = both((v, at) => record(v, at, { min: atLeast(0), max: atLeast(0) }), ordered('min', 'max'));

const ORIGIN = { basis: oneOf('stated', 'assumed', 'not-stated'), 'source?': text, 'note?': text };
const gainStage: Check = (v, at) => {
  record(v, at, typeof v === 'object' && v !== null && 'stepsDb' in v ? { name: text, stepsDb: list(atLeast(0)) } : { name: text, minDb: atLeast(0), maxDb: atLeast(0), stepDb: atLeast(0.01) });
};

/** Checks a product and returns it. The format is strict, so that a spelling mistake cannot hide a value. */
export function readProduct(v: unknown): Product {
  const sources = new Set(Object.keys(((v as Obj | null)?.sources as Obj | undefined) ?? {}));
  const known: Check = (s, at) => { if (!sources.has(s as string)) fail(at, 'is not in sources'); };
  const origin = (o: Origin, at: string) => {
    if (o.basis === 'stated') known(o.source, `${at}.source`);
    else if (o.source !== undefined) fail(`${at}.source`, 'is for a stated value');
    if (o.basis === 'assumed' && !o.note) fail(`${at}.note`, 'must say why the value is assumed');
  };
  const fact = (value: Check): Check => (f, at) => {
    record(f, at, { value: orNull(value), ...ORIGIN });
    const { value: is, ...o } = f as Fact<unknown>;
    if ((is === null) !== (o.basis === 'not-stated')) fail(`${at}.basis`, 'must be not-stated for a missing value, and only then');
    origin(o, at);
  };
  const tuning: Check = (t, at) => {
    record(t, at, { minHz: atLeast(0), maxHz: atLeast(0), by: oneOf('tuner', 'upconverter', 'direct-sampling'), ...ORIGIN });
    ordered('minHz', 'maxHz')(t, at);
    if ((t as Origin).basis === 'not-stated') fail(`${at}.basis`, 'must be stated or assumed');
    origin(t as Origin, at);
  };
  const p = record(v, 'product', {
    format: oneOf(FORMAT),
    id: matches(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'small letters, digits and hyphens'),
    name: text,
    maker: orNull(text),
    category: oneOf('sdr'),
    'generic?': flag,
    sources: (s, at) => {
      for (const [k, one] of Object.entries(record(s, at, Object.fromEntries(Object.keys(s as Obj ?? {}).map((x) => [x, () => {}])))))
        record(one, `${at}.${k}`, { title: text, url: matches(/^https:\/\//, 'a public https address'), 'revision?': text, read: matches(/^\d{4}-\d\d-\d\d$/, 'a date as 2026-12-23') });
    },
    usb: orNull((u, at) => record(u, at, {
      ids: list((i, a) => record(i, a, { vendorId: hexId, productId: hexId })),
      source: known,
      names: orNull(fact((n, a) => record(n, a, { manufacturer: text, product: text }))),
    })),
    radio: orNull((r, at) => record(r, at, {
      receiveChannels: fact(atLeast(1)), transmits: fact(flag), tuning: list(tuning), sampleRatesHz: fact(list(range)), usableRateHz: fact(atLeast(1)),
      resolutionBits: fact(atLeast(1)), sampleFormat: fact(oneOf('cs8', 'cu8')), gainStages: fact(list(gainStage)), basebandFiltersHz: fact(list(atLeast(1))),
      tuner: fact(text), clockErrorPpm: fact(atLeast(0)),
    })),
    antennaPower: fact((a, at) => record(a, at, { volts: atLeast(0), maxMilliamps: atLeast(0) })),
    supplyMilliamps: fact(range),
    modelSources: (l, at) => (Array.isArray(l) ? l.forEach((s, i) => known(s, `${at}[${i}]`)) : fail(at, 'must be a list')),
    model: () => {},
  }) as unknown as Product;
  stationModel(p);
  return p;
}

/** The product as a model of a station plan. */
export function stationModel(product: Product): Model {
  const plan = readStationPlan({ format: 'klgs-station-plan/1', station: product.id, models: { [product.id]: product.model }, units: [], links: [], open: [], feeds: [], redundancy: [], requiredLinks: [] });
  return plan.models[product.id]!;
}
