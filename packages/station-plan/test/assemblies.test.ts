import { describe, expect, it } from 'vitest';
import { ASSEMBLIES, listName } from '../src/assemblies';
import { checkStation, FORMAT, readStationPlan } from '../src/index';

function cable(from: string | null, to: string | null, signalClass = 'RF', cableType: string | null = null) {
  const end = (id: string, direction: string) => ({ kind: null, ports: [{ id, direction, signalClass }] });
  return checkStation(readStationPlan({
    format: FORMAT, station: 'cable', models: { a: end('OUT', 'out'), b: end('IN', 'in') },
    units: [{ id: 'a', model: 'a' }, { id: 'b', model: 'b' }],
    links: [{ id: 'run', from: { unit: 'a', port: 'OUT' }, to: { unit: 'b', port: 'IN' }, cable: cableType, connectors: { from, to } }],
  })).filter((f) => f.code === 'cable-not-listed');
}

describe('cable assemblies', () => {
  it.each([['SMA', 'N'], ['N', 'SMA'], ['2.92 mm', 'N']])('knows a cable from %s to %s', (a, b) => {
    expect(cable(a, b)).toEqual([]);
  });

  it('warns for a pair of connectors that no listed cable has, and names both', () => {
    expect(cable('BNC', 'RJ-45')).toMatchObject([{ severity: 'warning', ports: ['a:OUT', 'b:IN'], values: { connectors: ['BNC', 'RJ-45'], signalClass: 'RF' } }]);
  });

  it('warns for a signal that no listed cable with these connectors carries', () => {
    expect(cable('SMA', 'N', 'network')).toMatchObject([{ severity: 'warning', values: { signalClass: 'network' } }]);
  });

  it('says nothing about an unknown connector, a direct joint, waveguide, air or ground', () => {
    expect(cable(null, 'RJ-45')).toEqual([]);
    expect(cable('Own type', 'RJ-45')).toEqual([]);
    expect(cable('BNC', 'RJ-45', 'RF', 'direct')).toEqual([]);
    for (const signal of ['waveguide', 'air', 'ground']) expect(cable('BNC', 'RJ-45', signal)).toEqual([]);
  });

  it('writes each end as the check compares it, with a source', () => {
    for (const { ends, source } of ASSEMBLIES) {
      expect(ends.map(listName)).toEqual([...ends]);
      expect(source).toMatch(/^(assumed|https:\/\/\S+)$/);
    }
  });
});
