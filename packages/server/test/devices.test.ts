import { craftFromHello } from '../src/ground';
import { autonomyOf, sensorSources } from '@klgs/mission-klsat/telemetry';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkProfiles, deviceFromHello, loadDeviceProfiles, mergeLimits, parseDeviceProfile, resolveDevice } from '@klgs/mission/systems/devices';
import { sysRowDefs } from '../src/ground';
import raw from '@klgs/mission-klsat/profiles/spacecraft/klsat-1/systems.json';

const dir = fileURLToPath(new URL('../../../missions/klsat/profiles/devices/', import.meta.url));
const profiles = loadDeviceProfiles(dir);
const byMn = (defs: ReturnType<typeof sysRowDefs>, m: string) => defs.find((d) => d.mnemonic === m)!;

describe('device matching', () => {
  it('loads generic, simulator and the Nexus 5', () => {
    expect(profiles.map((p) => p.id).sort()).toEqual(['generic', 'lg-nexus-5', 'simulator']);
  });
  it('matches manufacturer/model whole and case-insensitively', () => {
    expect(resolveDevice(profiles, { manufacturer: 'LGE', model: 'Nexus 5' })).toMatchObject({ exact: true, profile: { id: 'lg-nexus-5' } });
    expect(resolveDevice(profiles, { manufacturer: 'lge', model: ' nexus  5 ' }).profile.id).toBe('lg-nexus-5');
    expect(resolveDevice(profiles, { manufacturer: 'KLSAT', model: 'Simulator' }).profile.id).toBe('simulator');
  });
  it('falls back to generic for an unknown model, a partial model and no report', () => {
    const unknown = resolveDevice(profiles, { manufacturer: 'Google', model: 'Pixel 9' });
    expect(unknown).toMatchObject({ exact: false, profile: { id: 'generic' }, reported: { manufacturer: 'Google', model: 'Pixel 9' } });
    expect(resolveDevice(profiles, { manufacturer: 'LGE', model: 'Nexus 5X' }).profile.id).toBe('generic');
    expect(resolveDevice(profiles, null)).toMatchObject({ exact: false, profile: { id: 'generic' }, reported: null });
  });
  it('reads the device from a hello and ignores a malformed one', () => {
    expect(deviceFromHello({ device: { manufacturer: ' LGE ', model: 'Nexus 5' } })).toEqual({ manufacturer: 'LGE', model: 'Nexus 5' });
    expect(deviceFromHello({})).toBeNull();
    expect(deviceFromHello({ device: { manufacturer: 5, model: 'x' } })).toBeNull();
    expect(deviceFromHello({ device: { manufacturer: '', model: '' } })).toBeNull();
  });
  it('the hello fixtures give the device they list', () => {
    const fx: { name: string; text: string; device: unknown; craft?: unknown }[] = JSON.parse(readFileSync(new URL('../../../missions/klsat/protocol/hello-fixtures.json', import.meta.url), 'utf8'));
    expect(fx.map((f) => f.name)).toContain('hello-sim-link');
    expect(fx.length).toBe(7);
    for (const f of fx) {
      expect(deviceFromHello(JSON.parse(f.text))).toEqual(f.device);
      expect(craftFromHello(JSON.parse(f.text))).toEqual(f.craft ?? null);
    }
    expect(craftFromHello({ craft: { id: 'x', name: 5 } })).toBeNull();
    expect(craftFromHello(null)).toBeNull();
  });
  it('names the source of each sensor, and says nothing for a craft that sends none', () => {
    expect(sensorSources(undefined)).toBeNull();
    expect(sensorSources([1, 0, 0, 2, 2, 1])).toEqual({ light: 'physical', pressure: 'none', proximity: 'none', accel: 'simulated', gyro: 'simulated', mag: 'physical' });
  });
  it('rejects duplicate ids, duplicate match strings and a missing generic', () => {
    const a = parseDeviceProfile({ id: 'generic', match: [] }); const b = parseDeviceProfile({ id: 'x', match: ['A/B'] }); const c = parseDeviceProfile({ id: 'y', match: ['a/b'] });
    expect(() => checkProfiles([a, b, c])).toThrow(/both/);
    expect(() => checkProfiles([a, a])).toThrow(/duplicate/);
    expect(() => checkProfiles([b])).toThrow(/generic/);
  });
});

describe('limit layers', () => {
  it('merges per field and reports the highest layer that set a threshold', () => {
    const m = mergeLimits({ yellowHigh: 4.2, redHigh: 4.25, min: 3, max: 4.5 }, { yellowHigh: 4.35 }, { redHigh: 9 });
    expect(m.limits).toEqual({ yellowHigh: 4.35, redHigh: 9, min: 3, max: 4.5 });
    expect(m.from).toBe('override');
    expect(mergeLimits({ yellowHigh: 4.2 }, { yellowHigh: 4.35 }, undefined).from).toBe('device');
    expect(mergeLimits({ yellowHigh: 4.2 }, undefined, undefined).from).toBe('craft');
    expect(mergeLimits({ min: 0, max: 5 }, undefined, undefined).from).toBeNull();
  });
  it('lets a later layer remove a threshold with null', () => {
    expect(mergeLimits({ yellowHigh: 1, redHigh: 2 }, { redHigh: null }, undefined).limits).toEqual({ yellowHigh: 1, redHigh: null });
  });
  it('craft defaults are generic and the Nexus 5 file restores today\'s numbers', () => {
    const generic = sysRowDefs(raw, {}, resolveDevice(profiles, null).profile.limits);
    expect(byMn(generic, 'BATT_V').limits).toMatchObject({ yellowHigh: 4.2, redHigh: 4.25 });
    expect(byMn(generic, 'BATT_V').from).toBe('craft');
    const nexus = sysRowDefs(raw, {}, resolveDevice(profiles, { manufacturer: 'LGE', model: 'Nexus 5' }).profile.limits);
    expect(byMn(nexus, 'BATT_V').limits).toEqual({ redLow: 3.3, yellowLow: 3.5, yellowHigh: 4.35, redHigh: 4.4, min: 3, max: 4.5 });
    for (const mn of ['BATT_V', 'BATT_I', 'BATT_T', 'MAG_B', 'WIFI_ACC']) expect(byMn(nexus, mn).from).toBe('device');
    expect(byMn(nexus, 'EPS_LOAD').from).toBe('craft');
  });
  it('Nexus 5 limits equal the craft limits before the split, for every hardware row except BATT_V', () => {
    const generic = sysRowDefs(raw);
    const nexus = sysRowDefs(raw, {}, profiles.find((p) => p.id === 'lg-nexus-5')!.limits);
    for (const mn of ['BATT_I', 'BATT_T', 'MAG_B', 'WIFI_ACC']) expect(byMn(nexus, mn).limits).toEqual(byMn(generic, mn).limits);
  });
  it('the override wins over the device and the craft, field by field', () => {
    const dev = profiles.find((p) => p.id === 'simulator')!.limits;
    const defs = sysRowDefs(raw, { BATT_V: { yellowHigh: 4.31 }, EPS_LOAD: { yellowHigh: 0.01 } }, dev);
    expect(byMn(defs, 'BATT_V')).toMatchObject({ from: 'override', limits: { yellowHigh: 4.31, redHigh: 4.4, redLow: 3.3 } });
    expect(byMn(defs, 'EPS_LOAD')).toMatchObject({ from: 'override', limits: { yellowHigh: 0.01, redHigh: 4 } });
    expect(byMn(sysRowDefs(raw, {}, dev), 'BATT_V')).toMatchObject({ from: 'device', limits: { yellowHigh: 4.3 } });
  });
});

describe('KLSAT-2 block descriptions', () => {
  it('name only blocks that exist', () => {
    const read = (f: string) => JSON.parse(readFileSync(new URL(`../../../missions/klsat/profiles/spacecraft/${f}`, import.meta.url), 'utf8'));
    const ids = read('klsat-1/systems.json').blocks.map((b: { id: string }) => b.id);
    for (const id of Object.keys(read('klsat-2/descriptions.json').blocks)) expect(ids).toContain(id);
  });
});

describe('onboard control', () => {
  it('is named from the packet codes, and absent when the craft sends none', () => {
    expect(autonomyOf(undefined)).toBeNull();
    expect(autonomyOf({ mode: 3, modeReason: 2, sunAngleDeg: null })).toEqual({ control: 'WAIT_FOR_SUN', modeReason: 'LOW_BATTERY', sunAngleDeg: null, pointing: null, nadirAngleDeg: null });
    expect(autonomyOf({ mode: 4, modeReason: 1, sunAngleDeg: 120 }, { target: 2, nadirAngleDeg: 0.5 })).toEqual({ control: 'NADIR_POINTING', modeReason: 'COMMAND', sunAngleDeg: 120, pointing: 'NADIR', nadirAngleDeg: 0.5 });
    expect(autonomyOf({ mode: 5, modeReason: 1, sunAngleDeg: 1 }, { target: 0, nadirAngleDeg: null })).toMatchObject({ control: 'DRIFT', pointing: 'OFF' });
    expect(autonomyOf({ mode: 9, modeReason: 9, sunAngleDeg: 1 })).toEqual({ control: 'UNKNOWN', modeReason: 'UNKNOWN', sunAngleDeg: 1, pointing: null, nadirAngleDeg: null });
  });
});
