import { expect } from 'vitest';
import { applyPatch, checkStation, FORMAT, readStationPlan, type FindingCode, type StationFinding, type StationPlan } from '../src/index';

/**
 * An invented Ku-band station. Everything it needs is stated, and it has no error and no warning.
 * Two modems and two upconverters share one amplifier, one feed and one LNB.
 */
type Fields = Record<string, unknown>;
export const level = (min: number, max: number) => ({ min, max, nominal: null, basis: 'stated' });
export const watt = (w: number) => ({ watts: w, kind: 'cw', basis: 'stated' });
export const gain = (from: string, to: string, min: number, max: number, more: Fields = {}) => ({ from, to, gainDb: { min, max }, dc: 'blocks', basis: { gainDb: 'stated', ...('saturationDbm' in more && { saturationDbm: 'stated' }) }, ...more });
const power = (id: string, direction: string, dc: Fields) => ({ id, direction, signalClass: 'power', connector: 'Terminal', gender: 'female', dc, required: true });

export const coax = (id: string, direction: string, signalClass: string, frequencyMHz: number[], more: Fields = {}) =>
  ({ id, direction, signalClass, frequencyMHz, connector: 'SMA', gender: 'female', impedanceOhm: 50, dc: { role: 'forbidden' }, ...more });
export const guide = (id: string, direction: string, frequencyMHz: number[], more: Fields = {}) =>
  ({ id, direction, signalClass: 'waveguide', frequencyMHz, connector: 'WR-75', dc: { role: 'forbidden' }, ...more });
const reference = (id: string, direction: string) =>
  coax(id, direction, '10MHz', [10, 10], { connector: 'BNC', ref10MHz: direction === 'in' ? 'needs' : 'supplies', required: direction === 'in',
    levelDbm: direction === 'in' ? level(-3, 10) : level(5, 7), ...(direction === 'in' && { damageDbm: 15 }) });

const IF = [950, 1450], UP = [14000, 14500], DOWN = [12200, 12700], KU = [10950, 14500];
const ONE_WATT = { powerRating: watt(1) };

const models: Record<string, Fields> = {
  modem: { kind: 'modem', ports: [
    coax('TX', 'out', 'IF', IF, { levelDbm: level(-20, -10) }),
    coax('RX', 'in', 'IF', IF, { levelDbm: level(-60, -20), damageDbm: 0 }),
    reference('REF', 'in'),
  ] },
  mixer: { kind: 'upconverter', loMHz: 13050, inverting: false, ports: [
    coax('IF', 'in', 'IF', IF, { levelDbm: level(-40, 0), damageDbm: 10, required: true }),
    coax('RF', 'out', 'RF', UP), reference('REF', 'in'),
  ], paths: [gain('IF', 'RF', 10, 20, { saturationDbm: 10 })] },
  combiner: { kind: 'combiner', ports: [
    coax('IN 1', 'in', 'RF', UP, ONE_WATT), coax('IN 2', 'in', 'RF', UP, ONE_WATT), coax('OUT', 'out', 'RF', UP),
  ], paths: [gain('IN 1', 'OUT', -4, -3), gain('IN 2', 'OUT', -4, -3)] },
  amplifier: { kind: 'high-power-amplifier', ports: [
    coax('IN', 'in', 'RF', UP, { levelDbm: level(-30, 10), damageDbm: 15 }), guide('OUT', 'out', UP),
  ], paths: [gain('IN', 'OUT', 50, 60, { saturationDbm: 53 })] },
  guide: { kind: 'waveguide', ports: [guide('A', 'in', UP, { powerRating: watt(300) }), guide('B', 'out', UP)], paths: [gain('A', 'B', -0.5, -0.5)] },
  diplexer: { kind: 'diplexer', ports: [
    guide('TX', 'in', UP, { powerRating: watt(300) }), guide('COMMON', 'bidirectional', KU, { powerRating: watt(300) }), guide('RX', 'out', DOWN),
  ], paths: [gain('TX', 'COMMON', -0.5, -0.3), gain('COMMON', 'RX', -0.5, -0.3)] },
  dish: { kind: 'antenna-feed', ports: [guide('FEED', 'bidirectional', KU, { levelDbm: level(-100, -80), powerRating: watt(500) })] },
  'front end': { kind: 'lnb', loMHz: 11250, inverting: false, ports: [
    guide('IN', 'in', DOWN, { levelDbm: level(-110, -40), damageDbm: 0 }),
    coax('OUT', 'out', 'IF', IF, { dc: { role: 'needs', minV: 15, maxV: 24 } }),
  ], paths: [gain('IN', 'OUT', 55, 60)] },
  supply: { kind: null, ports: [power('OUT', 'out', { role: 'supplies', volts: 18 })] },
  injector: { kind: 'bias-tee', ports: [
    coax('LNB', 'in', 'IF', IF, { ...ONE_WATT, dc: { role: 'supplies', volts: 18 } }), coax('IF', 'out', 'IF', IF),
    power('DC', 'in', { role: 'needs', minV: 12, maxV: 28 }),
  ], paths: [gain('LNB', 'IF', -0.5, -0.5), { from: 'DC', to: 'LNB', carries: ['dc'] }] },
  splitter: { kind: 'splitter', ports: [
    coax('IN', 'in', 'IF', IF, ONE_WATT), coax('OUT 1', 'out', 'IF', IF), coax('OUT 2', 'out', 'IF', IF),
  ], paths: [gain('IN', 'OUT 1', -4, -3), gain('IN', 'OUT 2', -4, -3)] },
  clock: { kind: 'reference', ports: ['1', '2', '3', '4'].map((n) => reference(n, 'out')) },
};

const units: [string, string, Fields?][] = [
  ['modem 1', 'modem', { powerDbm: -12 }], ['modem 2', 'modem'],
  ['converter 1', 'mixer', { gainDb: 15 }], ['converter 2', 'mixer'],
  ['combiner', 'combiner'], ['amplifier', 'amplifier', { outputLimitDbm: 50, tripDbm: 52 }], ['run', 'guide'],
  ['diplexer', 'diplexer'], ['dish', 'dish'], ['front end', 'front end'], ['injector', 'injector'], ['splitter', 'splitter'], ['clock', 'clock'], ['supply', 'supply'],
];

const end = (s: string) => { const [unit, port] = s.split(':'); return { unit, port }; };
const link = (id: string, from: string, to: string, signalClass: string, lossDb: number | null = 1, connector: string | null = signalClass === '10MHz' ? 'BNC' : 'SMA'): Fields =>
  ({ id, from: end(from), to: end(to), signalClass, lossDb, lossBasis: 'stated', cable: signalClass === 'waveguide' ? 'direct' : 'coax', connectors: { from: connector, to: connector } });

const links = [
  link('T1', 'modem 1:TX', 'converter 1:IF', 'IF'), link('T2', 'modem 2:TX', 'converter 2:IF', 'IF'),
  link('T3', 'converter 1:RF', 'combiner:IN 1', 'RF'), link('T4', 'converter 2:RF', 'combiner:IN 2', 'RF'),
  link('T5', 'combiner:OUT', 'amplifier:IN', 'RF'),
  link('W1', 'amplifier:OUT', 'run:A', 'waveguide', 0), link('W2', 'run:B', 'diplexer:TX', 'waveguide', 0),
  link('W3', 'diplexer:COMMON', 'dish:FEED', 'waveguide', 0), link('W4', 'diplexer:RX', 'front end:IN', 'waveguide', 0),
  link('R1', 'front end:OUT', 'injector:LNB', 'IF', 3), link('R2', 'injector:IF', 'splitter:IN', 'IF'),
  link('R3', 'splitter:OUT 1', 'modem 1:RX', 'IF'), link('R4', 'splitter:OUT 2', 'modem 2:RX', 'IF'),
  link('C1', 'clock:1', 'modem 1:REF', '10MHz'), link('C2', 'clock:2', 'modem 2:REF', '10MHz'),
  { id: 'P1', from: end('supply:OUT'), to: end('injector:DC'), signalClass: 'power', cable: 'wire', connectors: { from: 'Terminal', to: 'Terminal' }, genders: { from: 'male', to: 'male' } },
  link('C3', 'clock:3', 'converter 1:REF', '10MHz'), link('C4', 'clock:4', 'converter 2:REF', '10MHz'),
];

export const description = (): Fields => structuredClone({
  format: FORMAT, station: 'Hilltop', models, links,
  units: units.map(([id, model, settings]) => ({ id, model, settings, settingsBasis: Object.fromEntries(Object.keys(settings ?? {}).map((k) => [k, 'stated'])) })),
  open: [], feeds: [{ id: 'reference', kind: 'reference', source: 'clock', consumers: [], links: ['C1', 'C2', 'C3', 'C4'] }],
  redundancy: [{ role: 'modem', primary: 'modem 1', backup: 'modem 2' }],
});

export const hilltop = (): StationPlan => readStationPlan(description());
export const patched = (...patch: Fields[]): StationPlan => applyPatch(hilltop(), { format: FORMAT, kind: 'patch', patch });
export const check = (...patch: Fields[]): StationFinding[] => checkStation(patched(...patch));

export const setPort = (model: string, port: string, values: Fields) => ({ op: 'setPort', model, port, values });
export const setGain = (model: string, from: string, to: string, values: Fields) => ({ op: 'setPathGain', model, from, to, ...values });
export const setUnit = (unit: string, settings: Fields) => ({ op: 'setUnit', unit, settings });
export const removeLink = (id: string) => ({ op: 'removeLink', id });
export const addLink = (...args: Parameters<typeof link>) => ({ op: 'addLink', link: link(...args) });
export const addUnit = (id: string, model: string, more: Fields = {}) => ({ op: 'addUnit', unit: { id, model, ...more } });
export const addModel = (model: string, data: Fields) => ({ op: 'addModel', model, data });

type Loose = Record<string, any>;
/** The findings of a station whose description is changed in a way that no patch can. */
export const checkChanged = (change: (d: Loose) => void): StationFinding[] => {
  const d = description() as Loose;
  change(d);
  return checkStation(readStationPlan(d));
};

type Patch = Parameters<typeof check>[number];
export const at = (severity: string, findings: StationFinding[]) => findings.filter((f) => f.severity === severity);
export const place = (f: StationFinding) => `${f.code} ${(f.ports.length ? f.ports : f.units).join(', ')}`;
export const errors = (...patch: Patch[]) => at('error', check(...patch)).map(place);
export const warnings = (...patch: Patch[]) => at('warning', check(...patch)).map(place);
/** The findings of a wrong station that the healthy one does not have. */
export const notInHealthy = (findings: StationFinding[]) => {
  const before = new Set(check().map((f) => JSON.stringify(f)));
  return findings.filter((f) => !before.has(JSON.stringify(f)));
};
export const added = (...patch: Patch[]) => notInHealthy(check(...patch));
/** A finding in one line: severity, code, missing value if any, ports or units. */
export const line = (f: StationFinding) => [f.severity, f.code, ...(f.values.missing ? [f.values.missing] : []), (f.ports.length ? f.ports : f.units).join(', ')].join(' ');
export const lines = (...patch: Patch[]) => added(...patch).map(line);
export const only = (code: FindingCode, findings: StationFinding[]) => {
  const found = findings.filter((f) => f.code === code);
  expect(found).toHaveLength(1);
  return found[0]!;
};
