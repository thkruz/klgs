import type { Site } from './geometry';

/** `H` is in the plane of the equator. */
export type Polarization = 'H' | 'V' | 'RHCP' | 'LHCP';
export const POLARIZATIONS: readonly Polarization[] = ['H', 'V', 'RHCP', 'LHCP'];

export interface RepeaterSide {
  toward: 'ground' | 'spacecraft';
  gOverTDbK: number | null;
  eirpDbw: number | null;
  /** Null for a side toward the ground. */
  maxOffNadirDeg: number | null;
  extraLossDb: number;
  terminal: Site | null;
}

/** The amplifier of a channel, and how it is driven. */
export interface RepeaterAmplifier {
  sfdDbwM2: number;
  amplifier: 'twta' | 'sspa';
  gainMode: 'fgm' | 'alc';
  /** Both 0 with `fgm`. */
  alcOboDb: number;
  alcRangeDb: number;
}

/** One way through the repeater. `gOverTDbK` and `eirpDbw` are those of the channel or else of its side. */
export interface RepeaterChannel {
  id: string;
  from: string;
  to: string;
  receiveHz: number | null;
  sendHz: number | null;
  bandwidthHz: number;
  inverted: boolean;
  receivePolarization: Polarization | null;
  sendPolarization: Polarization | null;
  gOverTDbK: number | null;
  eirpDbw: number | null;
  /** Either this or `groundHopCn0DbHz` is there, and the other one is null. */
  amplifier: RepeaterAmplifier | null;
  groundHopCn0DbHz: number | null;
}

/** A geostationary satellite that repeats signals, as REPEATER.md of klsat describes it, version 1. */
export interface RepeaterSatellite {
  id: string;
  name: string;
  lonDeg: number;
  sides: ReadonlyMap<string, RepeaterSide>;
  channels: RepeaterChannel[];
}

/** A description that breaks the format. `field` is the place of the wrong value, for example `repeater.channels[0].to`. */
export class RepeaterError extends Error {
  override name = 'RepeaterError';
  constructor(readonly field: string, readonly reason: string) { super(`${field}: ${reason}`); }
}

type Obj = Record<string, unknown>;
const fail = (field: string, reason: string): never => { throw new RepeaterError(field, reason); };
const object = (v: unknown, at: string): Obj => (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Obj : fail(at, 'must be an object'));
const text = (v: unknown, at: string): string => (typeof v === 'string' && v !== '' ? v : fail(at, 'must be text'));
const within = (min: number, max: number) => (v: unknown, at: string): number =>
  (typeof v === 'number' && v >= min && v <= max ? v : fail(at, `must be a number from ${min} to ${max}`));
const oneOf = <T extends string>(allowed: readonly T[]) => (v: unknown, at: string): T => (allowed.includes(v as T) ? v as T : fail(at, `must be one of ${allowed.join(', ')}`));
const maybe = <T>(v: unknown, at: string, read: (v: unknown, at: string) => T): T | null => (v === undefined ? null : read(v, at));

const db = within(-200, 200), loss = within(0, 100), hertz = within(1, 1e12);

function readSide(v: unknown, at: string): RepeaterSide {
  const s = object(v, at), toward = oneOf(['ground', 'spacecraft'] as const)(s.toward, `${at}.toward`);
  return {
    toward,
    gOverTDbK: maybe(s.gOverTDbK, `${at}.gOverTDbK`, db), eirpDbw: maybe(s.eirpDbw, `${at}.eirpDbw`, db),
    maxOffNadirDeg: toward === 'spacecraft' ? within(0, 90)(s.maxOffNadirDeg, `${at}.maxOffNadirDeg`) : null,
    extraLossDb: maybe(s.extraLossDb, `${at}.extraLossDb`, loss) ?? 0,
    terminal: maybe(s.terminal, `${at}.terminal`, (t, where) => {
      const { latDeg, lonDeg, altM } = object(t, where);
      return { latDeg: within(-90, 90)(latDeg, `${where}.latDeg`), lonDeg: within(-180, 360)(lonDeg, `${where}.lonDeg`), altM: within(-500, 9000)(altM, `${where}.altM`) };
    }),
  };
}

function readChannel(v: unknown, at: string, sides: ReadonlyMap<string, RepeaterSide>): RepeaterChannel {
  const c = object(v, at);
  const side = (name: 'from' | 'to'): [string, RepeaterSide] => {
    const id = text(c[name], `${at}.${name}`);
    return [id, sides.get(id) ?? fail(`${at}.${name}`, 'is not a side')];
  };
  const [from, a] = side('from'), [to, b] = side('to');
  const channel: RepeaterChannel = {
    id: text(c.id, `${at}.id`), from, to,
    receiveHz: maybe(c.receiveHz, `${at}.receiveHz`, hertz), sendHz: maybe(c.sendHz, `${at}.sendHz`, hertz), bandwidthHz: hertz(c.bandwidthHz, `${at}.bandwidthHz`),
    inverted: maybe(c.inverted, `${at}.inverted`, (x, where) => (typeof x === 'boolean' ? x : fail(where, 'must be true or false'))) ?? false,
    receivePolarization: maybe(c.receivePolarization, `${at}.receivePolarization`, oneOf(POLARIZATIONS)),
    sendPolarization: maybe(c.sendPolarization, `${at}.sendPolarization`, oneOf(POLARIZATIONS)),
    gOverTDbK: maybe(c.gOverTDbK, `${at}.gOverTDbK`, db) ?? a.gOverTDbK, eirpDbw: maybe(c.eirpDbw, `${at}.eirpDbw`, db) ?? b.eirpDbw,
    amplifier: null, groundHopCn0DbHz: maybe(c.groundHopCn0DbHz, `${at}.groundHopCn0DbHz`, within(0, 200)),
  };
  const need = (value: unknown, field: string): void => { if (value === null) fail(`${at}.${field}`, 'is missing'); };
  if (channel.groundHopCn0DbHz !== null) {
    if (c.amplifier !== undefined) fail(at, 'has both an amplifier and groundHopCn0DbHz');
    if (a.toward === 'spacecraft') { need(channel.receiveHz, 'receiveHz'); need(channel.gOverTDbK, 'gOverTDbK'); }
    if (b.toward === 'spacecraft') { need(channel.sendHz, 'sendHz'); need(channel.eirpDbw, 'eirpDbw'); }
    return channel;
  }
  for (const f of ['receiveHz', 'sendHz', 'gOverTDbK', 'eirpDbw'] as const) need(channel[f], f);
  const gainMode = oneOf(['fgm', 'alc'] as const)(c.gainMode, `${at}.gainMode`), alc = gainMode === 'alc';
  return {
    ...channel,
    amplifier: {
      sfdDbwM2: db(c.sfdDbwM2, `${at}.sfdDbwM2`), amplifier: oneOf(['twta', 'sspa'] as const)(c.amplifier, `${at}.amplifier`), gainMode,
      alcOboDb: alc ? loss(c.alcOboDb, `${at}.alcOboDb`) : 0, alcRangeDb: alc ? loss(c.alcRangeDb, `${at}.alcRangeDb`) : 0,
    },
  };
}

/** Reads a satellite with a repeater. Throws `RepeaterError`. Unknown fields are left out, as the format asks. */
export function readRepeater(json: unknown): RepeaterSatellite {
  const s = object(json, 'satellite'), r = object(s.repeater, 'repeater');
  if (r.version !== 1) fail('repeater.version', 'must be 1');
  const sides = new Map(Object.entries(object(r.sides, 'repeater.sides')).map(([id, v]) => [id, readSide(v, `repeater.sides.${id}`)]));
  if (sides.size < 2) fail('repeater.sides', 'must have two or more');
  const channels = Array.isArray(r.channels) ? r.channels.map((c, i) => readChannel(c, `repeater.channels[${i}]`, sides)) : fail('repeater.channels', 'must be a list');
  const seen = new Set<string>();
  for (const { id } of channels) seen.has(id) ? fail('repeater.channels', `has "${id}" twice`) : seen.add(id);
  return { id: text(s.id, 'id'), name: text(s.name, 'name'), lonDeg: within(-180, 360)(s.lonDeg, 'lonDeg'), sides, channels };
}
