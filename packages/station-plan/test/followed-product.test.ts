import { readFileSync } from 'node:fs';
import { findProduct, HARDWARE } from '@klgs/equipment/hardware/products';
import { describe, expect, it } from 'vitest';
import { FORMAT, KINDS, readStationPlan, stationModel } from '../src/index';

type Fields = Record<string, any>;
const read = (model: Fields) => readStationPlan({ format: FORMAT, station: 'one model', models: { m: model }, units: [], links: [] }).models['m']!;
const PAD = 'mini-circuits-bw-n20w5';

describe('a model that follows a product', () => {
  it('takes the connections, maker and name from the record', () => {
    const model = read({ product: PAD });
    expect(model.ports).toEqual(stationModel(findProduct(PAD)!).ports);
    expect(model.modeledOn).toEqual({ maker: 'Mini-Circuits', product: 'BW-N20W5+ fixed attenuator', document: 'BW-N20W5+ data sheet', differs: null });
  });

  it('takes the power from the record, or states its own', () => {
    const modem = { product: 'comtech-cdd-564l' }, inlet = (m: Fields) => read(m).ports.find((p) => p.id === 'AC power inlet')!.mains;
    expect(inlet(modem)).toEqual({ role: 'needs', volts: null, minV: 100, maxV: 240, watts: 75, wattsKind: 'typical' });
    expect(inlet({ ...modem, ports: [{ id: 'AC power inlet', mains: { role: 'needs', watts: 140 } }] })).toEqual({ role: 'needs', volts: null, minV: null, maxV: null, watts: 140 });
  });

  it('states only its own differences', () => {
    const model = read({
      product: PAD, modeledOn: { differs: 'ours' },
      ports: [{ id: 'Output', required: true }, { id: 'Test', direction: 'out' }],
      paths: [{ from: 'Input', to: 'Output', notes: 'ours' }],
    });
    expect(model.ports.map((p) => [p.id, p.required, p.connector])).toEqual([['Input', true, 'N'], ['Output', true, 'N'], ['Test', false, null]]);
    expect(model.paths[0]).toMatchObject({ gainDb: { min: -20, max: -20 }, basis: { gainDb: 'stated' }, notes: 'ours' });
    expect(model.modeledOn?.differs).toBe('ours');
    // The record stays as it was, and a model that was read reads the same again.
    expect(read({ product: PAD }).ports[1]!.required).toBe(false);
    expect(read(structuredClone(model) as Fields)).toEqual(model);
  });

  it('keeps the basis of the other values of a path', () => {
    const model = read({ product: 'cpi-t22ci', paths: [{ from: 'RF input (J7)', to: 'RF output (J8)', gainDb: { min: 40, max: 70 }, basis: { gainDb: 'assumed' } }] });
    expect(model.paths[0]!.basis).toEqual({ ratedOutputDbm: 'stated', gainDb: 'assumed' });
  });

  it('takes no basis of the record for a value that the station states without one', () => {
    const paths = read({ product: PAD, paths: [{ from: 'Input', to: 'Output', gainDb: { min: -3, max: -3 } }] }).paths;
    expect(paths[0]!.basis).toEqual({});
    const port = read({ product: 'keysight-n9010b', ports: [{ id: 'RF input', damageDbm: 10 }] }).ports.find((p) => p.id === 'RF input')!;
    expect([port.damageDbm, port.damageBasis]).toEqual([10, 'not-stated']);
  });

  it('compares carried services as a set when merging product paths', () => {
    const path = { from: 'Input', to: 'Output' };
    const paths = [['dc'], ['10MHz']].map((carries) => ({ ...path, carries }));
    expect(read({ product: PAD, paths }).paths.map((p) => p.carries)).toEqual([null, ['dc'], ['10MHz']]);
    const duplicate = [['dc', '10MHz'], ['10MHz', 'dc']].map((carries) => ({ ...path, carries }));
    expect(() => read({ product: PAD, paths: duplicate })).toThrow('twice');
  });

  it.each(['supplies', 'needs', 'none'])('accepts the reference clock role %s', (ref10MHz) => {
    const model = read({ product: PAD, ports: [{ id: 'Input', ref10MHz }] });
    expect(model.ports.find((p) => p.id === 'Input')!.ref10MHz).toBe(ref10MHz);
  });

  it('reports the field of an invalid port override', () => {
    for (const field of ['impedanceOhm', 'levelDbm', 'transmitDbm', 'dc', 'frequencyMHz', 'damageDbm', 'damageBasis', 'mains', 'ref10MHz']) {
      expect(() => read({ product: PAD, ports: [{ id: 'Input', [field]: false }] })).toThrow('.' + field);
    }
  });

  it('adds a path that carries something else, and keeps the signal path', () => {
    const dc = { from: 'Input', to: 'Output', carries: ['dc'] };
    const model = read({ product: PAD, paths: [dc] });
    expect(model.paths.map((p) => [p.carries, p.gainDb])).toEqual([[null, { min: -20, max: -20 }], [['dc'], null]]);
    expect(read({ product: PAD, paths: [{ from: 'Input', to: 'Output', notes: 'ours' }, dc] }).paths.map((p) => p.notes)).toEqual(['ours', undefined]);
  });

  it('tells the positions of a switch apart', () => {
    const P = 'fairview-fmwgs6025';
    const to2 = { from: 'Port 1', to: 'Port 2', position: '1-2', notes: 'two' };
    const to4 = { from: 'Port 1', to: 'Port 4', position: '1-4', notes: 'four' };
    expect(read({ product: P, paths: [to4, to2] }).paths.map((p) => [p.to, p.position, p.notes])).toEqual([['Port 2', '1-2', 'two'], ['Port 4', '1-4', 'four']]);
    expect(read({ product: P, paths: [{ ...to2, position: '3-2' }] }).paths).toHaveLength(3);
    // Without the position it is another path, and it would add to the one of the record.
    expect(() => read({ product: P, paths: [{ from: 'Port 1', to: 'Port 2' }] })).toThrow('second path');
  });

  it('gives a position to a path of the record that has none', () => {
    const model = read({ product: PAD, paths: [{ from: 'Input', to: 'Output', position: 'on' }] });
    expect(model.paths.map((p) => [p.position, p.gainDb])).toEqual([['on', { min: -20, max: -20 }]]);
  });

  it('can say what differs from a record without a maker', () => {
    const model = read({ product: 'rtl2832u-generic', modeledOn: { differs: 'ours' } });
    expect(model.modeledOn).toEqual({ maker: null, product: null, document: null, differs: 'ours' });
    expect(read(structuredClone(model) as Fields)).toEqual(model);
    expect(() => read({ kind: 'sdr', ports: [], modeledOn: { differs: 'ours' } })).toThrow('models.m.modeledOn.maker');
  });

  it('refuses a product that is not there, another maker, one port twice and a misspelt field', () => {
    expect(() => read({ product: 'no-such-product' })).toThrow('models.m.product');
    expect(() => read({ product: PAD, modeledOn: { maker: 'another' } })).toThrow('models.m.modeledOn.maker');
    expect(() => read({ product: PAD, ports: [{ id: 'Output' }, { id: 'Output' }] })).toThrow('twice');
    expect(() => read({ product: PAD, ports: [{ id: 'Output', requred: true }] })).toThrow('requred');
  });

  it.each(HARDWARE.map((p) => [p.id, p] as const))('%s reads as a model', (_id, product) => {
    const { kind } = stationModel(product);
    if (kind !== null) expect(Object.values(KINDS).flat()).toContain(kind);
  });
});

describe('the reference station', () => {
  const station = JSON.parse(readFileSync(new URL('./reference-station/c-band-reference.station.json', import.meta.url), 'utf8'));
  const followers = Object.entries<Fields>(station.models).filter(([, m]) => m.product);

  it('follows the records for its 44 models of products', () => {
    expect(followers).toHaveLength(44);
    expect(new Set(followers.map(([, m]) => m.product))).toEqual(new Set(HARDWARE.map((p) => p.id)));
    expect(station.models['pad-drive'].product).toBe(station.models['pad-20db'].product);
    expect(station.models['sit-stand-desk-up']).toEqual(station.models['sit-stand-desk']);
  });

  it('keeps no second copy of what a record says', () => {
    const repeated: string[] = [];
    for (const [name, model] of followers) {
      const record = findProduct(model.product)!.model as unknown as Record<string, Fields[]>;
      for (const [list, keys] of [['ports', ['id']], ['paths', ['from', 'to', 'position', 'carries']]] as const) for (const own of model[list] ?? []) {
        const base = record[list]!.find((b) => keys.every((k) => JSON.stringify(b[k]) === JSON.stringify(own[k])));
        for (const [k, v] of Object.entries(base ? own : {})) {
          const withOwnValue = k === 'basis' && Object.keys(v as Fields).every((value) => value in own);
          if (!(keys as readonly string[]).includes(k) && !withOwnValue && JSON.stringify(v) === JSON.stringify(base![k])) repeated.push(`${name} ${own.id ?? own.from} ${k}`);
        }
      }
    }
    expect(repeated).toEqual([]);
  });
});
