import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { applyPatch, checkStation, readStationPlan, type StationFinding } from '../src/index';

/** A complete C-band station, and wrong versions of it that each hold the findings they must give. */
const folder = new URL('./reference-station/', import.meta.url);
const read = (name: string) => JSON.parse(readFileSync(new URL(name, folder), 'utf8'));
type Expected = Pick<StationFinding, 'code' | 'severity' | 'units' | 'ports' | 'links' | 'values'>;

const station = readStationPlan(read('c-band-reference.station.json'));
const healthy = checkStation(station);
const files = readdirSync(new URL('wrong/', folder)).sort();

const isSame = (a: unknown, b: unknown) => typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) < 0.05 : JSON.stringify(a) === JSON.stringify(b);
/** The lists name three values in their own way. */
function hasValue(f: StationFinding, key: string, want: unknown): boolean {
  // The power at the output of the amplifier. The finding gives the power at the part, after up to 1 dB of loss.
  if (key === 'amplifierMaxDbm') { const loss = Number(want) - Number(f.values.unprotectedDbm); return loss > -0.05 && loss < 1; }
  if (key === 'ratingDbm') return isSame(f.values.limitDbm, want);
  // The feed that is shared. The finding names its units and not the feed.
  if (key === 'feed') return true;
  return isSame(f.values[key], want);
}
const placesOf = (e: Expected) => e.ports.length ? e.ports : e.units;
/** Whether a finding is the expected one at a port, or at a unit when no port is named. One expectation can name several. */
const isAt = (f: StationFinding, e: Expected, place: string) => f.code === e.code && f.severity === e.severity
  && (e.ports.length ? f.ports : f.units).includes(place) && Object.entries(e.values).every(([k, v]) => hasValue(f, k, v));
const fits = (f: StationFinding, e: Expected) => placesOf(e).some((p) => isAt(f, e, p));
const isFound = (found: StationFinding[], e: Expected) => placesOf(e).every((p) => found.some((f) => isAt(f, e, p)));
const name = (f: Expected | StationFinding) => `${f.severity} ${f.code} ${[...f.ports, ...f.units, ...f.links].join(' ')} ${JSON.stringify(f.values)}`;

/** Models of the station that follow no product. */
const NO_PRODUCT = [
  'cell', 'cell-antennas', 'data', 'exhaust-duct-a', 'exhaust-duct-b', 'exhaust-section-a', 'exhaust-section-b',
  'fiber', 'generator', 'gps-antenna', 'horn', 'ops-room', 'pressure-window', 'room', 'utility', 'waveguide-run',
  'wg-section-a', 'wg-section-b', 'yard-hood',
];

describe('the reference station', () => {
  it('names the product of every model that follows one', () => {
    const without = Object.entries(station.models).filter(([, m]) => !m.modeledOn).map(([id]) => id);
    expect(without.sort()).toEqual(NO_PRODUCT);
  });

  it('gives the same findings without the product names', () => {
    const models = Object.fromEntries(Object.entries(station.models).map(([id, { modeledOn, ...m }]) => [id, m]));
    expect(checkStation({ ...station, models })).toEqual(healthy);
  });

  it('has no error and only its known warnings', () => {
    const expected: Expected[] = read('expected.json').expect;
    const found = healthy.filter((f) => f.severity !== 'info');
    expect(found.filter((f) => f.severity === 'error').map(name)).toEqual([]);
    expect(expected.filter((e) => !isFound(healthy, e)).map(name)).toEqual([]);
    expect(found.filter((f) => !expected.some((e) => fits(f, e))).map(name)).toEqual([]);
    expect(found).toHaveLength(6);
  });

  it('comes with all its wrong versions', () => { expect(files).toHaveLength(52); });

  it.each(files)('gives the expected findings for %s', (file) => {
    const patch = read(`wrong/${file}`);
    const expected: Expected[] = patch.expect;
    const found = checkStation(applyPatch(station, patch));
    expect(expected.length).toBeGreaterThan(0);
    expect(expected.filter((e) => !isFound(found, e)).map(name)).toEqual([]);
    // The wrong part causes the finding, and nothing else becomes an error.
    expect(expected.filter((e) => isFound(healthy, e)).map(name)).toEqual([]);
    expect(found.filter((f) => ['cable-not-listed', 'mains-voltage-mismatch', 'ups-over-load'].includes(f.code)).map(name)).toEqual([]);
    expect(found.filter((f) => f.severity === 'error' && !expected.some((e) => fits(f, e))).map(name)).toEqual([]);
  });
});
