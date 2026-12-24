import { POLARIZATIONS, readRepeater, RepeaterError } from '@klgs/space-link';
import { FORMAT } from './types';
import type { Carrier, Dish, OffAxisGain, OwnCarrier, Satellite, SpectrumPlanInput } from './types';

/** An input that breaks the format. `field` is the place of the wrong value, for example `carriers[2].dish`. */
export class SpectrumPlanError extends Error {
  override name = 'SpectrumPlanError';
  constructor(readonly field: string, readonly reason: string) { super(`${field}: ${reason}`); }
}

type Obj = Record<string, unknown>;
type Read<T> = (v: unknown, at: string) => T;
const fail = (field: string, reason: string): never => { throw new SpectrumPlanError(field, reason); };

/** An object with these fields and no others, so that a misspelt field is not lost. */
function record(v: unknown, at: string, ...fields: string[]): Obj {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return fail(at, 'must be an object');
  for (const k of Object.keys(v)) if (!fields.includes(k)) fail(`${at}.${k}`, 'is not a field of the format');
  return v as Obj;
}
const id: Read<string> = (v, at) => (typeof v === 'string' && v !== '' && !/[:\p{Cc}]/u.test(v) ? v : fail(at, 'must be text without a colon'));
const flag: Read<boolean> = (v, at) => (typeof v === 'boolean' ? v : fail(at, 'must be true or false'));
const within = (min: number, max: number): Read<number> => (v, at) => (typeof v === 'number' && v >= min && v <= max ? v : fail(at, `must be a number from ${min} to ${max}`));
const oneOf = <T extends string>(allowed: readonly T[]): Read<T> => (v, at) => (allowed.includes(v as T) ? v as T : fail(at, `must be one of ${allowed.join(', ')}`));
const maybe = <T>(v: unknown, at: string, read: Read<T>): T | null => (v === undefined || v === null ? null : read(v, at));
const list = <T>(v: unknown, at: string, read: Read<T>): T[] => (Array.isArray(v) ? v.map((x, i) => read(x, `${at}[${i}]`)) : fail(at, 'must be a list'));
const some = <T>(v: unknown, at: string, read: Read<T>): T[] => (v === undefined ? [] : list(v, at, read));

const hertz = within(1, 1e12), db = within(-200, 200), loss = within(0, 200), degrees = within(-180, 360);

const ownCarrier: Read<OwnCarrier> = (v, at) => {
  const o = record(v, at, 'id', 'direction', 'frequencyHz', 'betweenHz', 'bandwidthHz', 'polarization', 'eirpDbw', 'dish');
  const c: OwnCarrier = {
    id: id(o.id, `${at}.id`), direction: oneOf(['up', 'down'] as const)(o.direction, `${at}.direction`),
    frequencyHz: maybe(o.frequencyHz, `${at}.frequencyHz`, hertz),
    betweenHz: maybe(o.betweenHz, `${at}.betweenHz`, (b, where) => { const [low, high, ...more] = list(b, where, hertz); return low! < high! && !more.length ? [low!, high!] : fail(where, 'must be a low and a high frequency'); }),
    bandwidthHz: hertz(o.bandwidthHz, `${at}.bandwidthHz`), polarization: maybe(o.polarization, `${at}.polarization`, oneOf(POLARIZATIONS)),
    eirpDbw: db(o.eirpDbw, `${at}.eirpDbw`), dish: maybe(o.dish, `${at}.dish`, id),
  };
  if ((c.frequencyHz === null) === (c.betweenHz === null)) fail(at, 'must have either frequencyHz or betweenHz');
  if ((c.direction === 'up') !== (c.dish !== null)) fail(`${at}.dish`, 'must be there for "up" only');
  return c;
};

const satellite: Read<Satellite> = (v, at) => {
  // `name` and `sources` are there so that a description in the format of klsat can be used as it is.
  const o = record(v, at, 'id', 'name', 'lonDeg', 'moving', 'repeater', 'sources', 'ownCarriers', 'uncoordinated');
  const s = {
    id: id(o.id, `${at}.id`), lonDeg: maybe(o.lonDeg, `${at}.lonDeg`, degrees),
    ownCarriers: some(o.ownCarriers, `${at}.ownCarriers`, ownCarrier), uncoordinated: maybe(o.uncoordinated, `${at}.uncoordinated`, flag) ?? false,
  };
  if ((s.lonDeg === null) !== (maybe(o.moving, `${at}.moving`, flag) ?? false)) fail(at, 'must have either lonDeg or moving: true');
  unique(s.ownCarriers, `${at}.ownCarriers`);
  if (o.repeater === undefined) return { ...s, repeater: null };
  if (s.lonDeg === null) fail(`${at}.repeater`, 'must be on a satellite with lonDeg');
  try {
    return { ...s, repeater: readRepeater({ id: s.id, name: o.name ?? s.id, lonDeg: s.lonDeg, repeater: o.repeater }) };
  } catch (e) { return e instanceof RepeaterError ? fail(`${at}.${e.field}`, e.reason) : fail(at, String(e)); }
};

const dish: Read<Dish> = (v, at) => {
  const o = record(v, at, 'id', 'latDeg', 'lonDeg', 'altM', 'diameterM', 'transmitGainDbi', 'receiveGainDbi', 'systemTemperatureK', 'pattern', 'crossPolarIsolationDb', 'offAxisCrossPolarIsolationDb');
  return {
    id: id(o.id, `${at}.id`), latDeg: within(-90, 90)(o.latDeg, `${at}.latDeg`), lonDeg: degrees(o.lonDeg, `${at}.lonDeg`), altM: maybe(o.altM, `${at}.altM`, within(-500, 9000)) ?? 0,
    diameterM: within(0.01, 1000)(o.diameterM, `${at}.diameterM`), transmitGainDbi: db(o.transmitGainDbi, `${at}.transmitGainDbi`), receiveGainDbi: db(o.receiveGainDbi, `${at}.receiveGainDbi`),
    systemTemperatureK: within(1, 1e6)(o.systemTemperatureK, `${at}.systemTemperatureK`),
    pattern: typeof o.pattern === 'function' ? o.pattern as OffAxisGain : oneOf(['itu-r-f.699-9'] as const)(o.pattern, `${at}.pattern`),
    crossPolarIsolationDb: maybe(o.crossPolarIsolationDb, `${at}.crossPolarIsolationDb`, loss),
    offAxisCrossPolarIsolationDb: maybe(o.offAxisCrossPolarIsolationDb, `${at}.offAxisCrossPolarIsolationDb`, loss) ?? 0,
  };
};

const carrier: Read<Carrier> = (v, at) => {
  const o = record(v, at, 'id', 'satellite', 'channel', 'bandwidthHz', 'sendingDish', 'receivingDish', 'uplinkEirpDbw', 'uplinkLossDb', 'downlinkLossDb', 'requiredCniDb', 'uplinkHz', 'downlinkHz');
  const c: Carrier = {
    id: id(o.id, `${at}.id`), satellite: id(o.satellite, `${at}.satellite`), channel: id(o.channel, `${at}.channel`), bandwidthHz: hertz(o.bandwidthHz, `${at}.bandwidthHz`),
    sendingDish: maybe(o.sendingDish, `${at}.sendingDish`, id), receivingDish: maybe(o.receivingDish, `${at}.receivingDish`, id), uplinkEirpDbw: db(o.uplinkEirpDbw, `${at}.uplinkEirpDbw`),
    uplinkLossDb: maybe(o.uplinkLossDb, `${at}.uplinkLossDb`, loss) ?? 0, downlinkLossDb: maybe(o.downlinkLossDb, `${at}.downlinkLossDb`, loss) ?? 0,
    requiredCniDb: maybe(o.requiredCniDb, `${at}.requiredCniDb`, db), uplinkHz: maybe(o.uplinkHz, `${at}.uplinkHz`, hertz), downlinkHz: maybe(o.downlinkHz, `${at}.downlinkHz`, hertz),
  };
  if (c.uplinkHz !== null && c.downlinkHz !== null) fail(at, 'must not have both uplinkHz and downlinkHz, because the channel gives the other one');
  return c;
};

function unique(items: { id: string }[], at: string): void {
  const seen = new Set<string>();
  for (const { id: i } of items) seen.has(i) ? fail(at, `has "${i}" twice`) : seen.add(i);
}

/** Reads the input of `planSpectrum`. Throws `SpectrumPlanError`. */
export function readSpectrumPlan(json: unknown): SpectrumPlanInput {
  const o = record(json, 'plan', 'format', 'satellites', 'dishes', 'carriers', 'simultaneous', 'limits');
  if (o.format !== FORMAT) fail('format', `must be ${FORMAT}`);
  const l = record(o.limits ?? {}, 'limits', 'coordinationArcs', 'noiseRisePercent', 'coLocatedDeg');
  const plan: SpectrumPlanInput = {
    satellites: list(o.satellites, 'satellites', satellite), dishes: list(o.dishes, 'dishes', dish), carriers: list(o.carriers, 'carriers', carrier),
    simultaneous: some(o.simultaneous, 'simultaneous', (p, at) => { const [a, b, ...more] = list(p, at, id); return a !== undefined && b !== undefined && a !== b && !more.length ? [a, b] : fail(at, 'must name two satellites'); }),
    limits: {
      coordinationArcs: some(l.coordinationArcs, 'limits.coordinationArcs', (a, at) => {
        const r = record(a, at, 'lowHz', 'highHz', 'arcDeg'), lowHz = hertz(r.lowHz, `${at}.lowHz`), highHz = hertz(r.highHz, `${at}.highHz`);
        return lowHz < highHz ? { lowHz, highHz, arcDeg: within(0, 180)(r.arcDeg, `${at}.arcDeg`) } : fail(at, 'must have lowHz under highHz');
      }),
      noiseRisePercent: maybe(l.noiseRisePercent, 'limits.noiseRisePercent', within(0, 1e6)), coLocatedDeg: maybe(l.coLocatedDeg, 'limits.coLocatedDeg', within(0, 180)) ?? 0,
    },
  };
  for (const key of ['satellites', 'dishes', 'carriers'] as const) unique(plan[key], key);

  const satellites = new Map(plan.satellites.map((s) => [s.id, s])), dishes = new Set(plan.dishes.map((d) => d.id));
  const knownDish = (d: string | null, at: string) => { if (d !== null && !dishes.has(d)) fail(at, 'is not a dish'); };
  plan.satellites.forEach((s, i) => s.ownCarriers.forEach((c, j) => {
    knownDish(c.dish, `satellites[${i}].ownCarriers[${j}].dish`);
    if (s.uncoordinated && c.frequencyHz === null) fail(`satellites[${i}].ownCarriers[${j}]`, 'must have a fixed frequency, because the satellite is uncoordinated');
  }));
  plan.simultaneous.forEach((pair, i) => {
    for (const s of pair) if (!satellites.has(s)) fail(`simultaneous[${i}]`, `names "${s}", which is not a satellite`);
    if (pair.every((s) => satellites.get(s)!.lonDeg !== null)) fail(`simultaneous[${i}]`, 'must have a moving satellite');
  });
  plan.carriers.forEach((c, i) => {
    const at = `carriers[${i}]`, s = satellites.get(c.satellite) ?? fail(`${at}.satellite`, 'is not a satellite');
    const channel = s.repeater?.channels.find((x) => x.id === c.channel) ?? fail(`${at}.channel`, 'is not a channel of the satellite');
    knownDish(c.sendingDish, `${at}.sendingDish`); knownDish(c.receivingDish, `${at}.receivingDish`);
    if (channel.receiveHz === null && channel.sendHz === null) fail(`${at}.channel`, 'has no frequency');
    for (const [own, center] of [['uplinkHz', channel.receiveHz], ['downlinkHz', channel.sendHz]] as const) if (c[own] !== null && center === null) fail(`${at}.${own}`, 'is on a side of the channel without a frequency');
    if (s.uncoordinated && c.uplinkHz === null && c.downlinkHz === null) fail(at, 'must have a fixed frequency, because the satellite is uncoordinated');
  });
  return plan;
}
