import { describe, expect, it } from 'vitest';
import { checkStation, FORMAT, readStationPlan, StationPlanError, type StationFinding } from '../src/index';

/** A wall outlet, a power strip and a radio with a supply input. */
type Fields = Record<string, any>;

const inlet = (id: string, more: Fields = {}) => ({ id, direction: 'in', signalClass: 'power', connector: 'IEC C14', mains: { role: 'needs', minV: 200, maxV: 240, ...more } });
const outlet = (id: string, more: Fields = {}) => ({ id, direction: 'out', signalClass: 'power', connector: 'IEC C13', mains: { role: 'supplies', ...more } });
const lead = (id: string, from: [string, string], to: [string, string]) =>
  ({ id, from: { unit: from[0], port: from[1] }, to: { unit: to[0], port: to[1] }, connectors: { from: 'IEC C14', to: 'IEC C13' }, genders: {} });

function plan(volts: number | null, more: Fields = {}): Fields {
  const models: Record<string, Fields> = {
    wall: { kind: null, ports: [outlet('OUT', { volts })] },
    strip: { kind: null, ports: [inlet('IN', { minV: 90, maxV: 250 }), outlet('OUT')] },
    radio: { kind: null, ports: [inlet('AC', more)] },
  };
  return {
    format: FORMAT, station: 'mains', models,
    units: Object.keys(models).map((id) => ({ id, model: id })),
    links: [lead('feed', ['wall', 'OUT'], ['strip', 'IN']), lead('radio power', ['strip', 'OUT'], ['radio', 'AC'])],
  };
}
const check = (p: Fields): StationFinding[] => checkStation(readStationPlan(p));
const mains = (p: Fields) => check(p)
  .filter((f) => f.code === 'mains-voltage-mismatch' || String(f.values.missing).startsWith('mains.'))
  .map((f) => `${f.severity} ${f.code} ${f.ports.join()} ${f.values.missing ?? f.values.volts}`);

describe('mains voltage', () => {
  it('passes a voltage inside the range, also through a power strip', () => {
    expect(mains(plan(230))).toEqual([]);
    expect(check(plan(230)).filter((f) => f.severity === 'error')).toEqual([]);
  });

  it('is an error outside the range, against the outlet that states the voltage', () => {
    expect(mains(plan(120))).toEqual(['error mains-voltage-mismatch radio:AC,wall:OUT 120']);
  });

  it('reports a voltage or a range that is not known, and no error', () => {
    expect(mains(plan(null))).toEqual(['info value-unknown wall:OUT mains.volts']);
    expect(mains(plan(120, { minV: null, maxV: null }))).toEqual(['info value-unknown radio:AC mains.maxV', 'info value-unknown radio:AC mains.minV']);
  });

  it('refuses a role that it does not know', () => {
    expect(() => readStationPlan(plan(230, { role: 'passes' }))).toThrow(StationPlanError);
  });
});
