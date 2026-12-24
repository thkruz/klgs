import type { Product } from '@klgs/equipment/receivers/product';
import { PRODUCTS } from '@klgs/equipment/receivers/products';
import { describe, expect, it } from 'vitest';
import { checkStation, FORMAT, readStationPlan, stationModel, type StationFinding } from '../src/index';

/** A small bench for each radio record: a signal source on its antenna port and a computer on its USB port. */
type Fields = Record<string, any>;

const antennaPort = (product: Product) => stationModel(product).ports.find((p) => p.signalClass === 'RF')!;

/** `dbm` is what the source puts out. */
function bench(product: Product, dbm: number): StationFinding[] {
  const radio = stationModel(product);
  const antenna = antennaPort(product);
  const usb = radio.ports.find((p) => p.signalClass === 'usb')!;
  const [low, high] = antenna.frequencyMHz!;
  const frequencyMHz = [(low + high) / 2, (low + high) / 2];
  // The source has the connectors that fit the record. Where the record names none, the bench names none.
  const source = {
    id: 'OUT', direction: 'out', signalClass: 'RF', connector: 'SMA', gender: 'female', impedanceOhm: 50,
    frequencyMHz, levelDbm: { min: dbm, max: dbm, nominal: dbm, basis: 'stated' },
  };
  const host = {
    id: 'USB', direction: 'bidirectional', signalClass: 'usb', connector: usb.connector,
    gender: usb.gender === 'female' ? 'male' : usb.gender && 'female',
  };
  const models: Fields = {
    radio,
    source: { kind: 'reference-source', ports: [source] },
    computer: { kind: null, ports: [host] },
  };
  return checkStation(readStationPlan({
    format: FORMAT,
    station: 'radio bench',
    models,
    units: ['radio', 'source', 'computer'].map((id) => ({ id, model: id })),
    links: [
      {
        id: 'coax', from: { unit: 'source', port: 'OUT' }, to: { unit: 'radio', port: antenna.id },
        lossDb: 0, lossBasis: 'stated', connectors: { from: 'SMA', to: antenna.connector },
      },
      { id: 'usb', from: { unit: 'computer', port: 'USB' }, to: { unit: 'radio', port: usb.id }, cable: 'direct' },
    ],
  }));
}

const errors = (found: StationFinding[]) => found.filter((f) => f.severity === 'error');
const WEAK = -60, TRANSMITTER = 37;

describe.each(PRODUCTS.map((p) => [p.id, p] as const))('a bench with %s', (_id, product) => {
  const { id, damageDbm } = antennaPort(product);

  it('has no error with a weak signal', () => {
    expect(errors(bench(product, WEAK))).toEqual([]);
  });

  if (damageDbm !== null) {
    it('has an error with a transmitter above the stated safe input', () => {
      const found = errors(bench(product, damageDbm + 10));
      expect(found.map((f) => `${f.code} ${f.ports.join()} ${f.values.limit}`)).toEqual([`level-over-limit radio:${id} damageDbm`]);
    });
  } else {
    // No limit is made up: the check says that it does not know what the radio survives.
    it('reports rating-unknown, not an error, with a transmitter', () => {
      const found = bench(product, TRANSMITTER);
      expect(errors(found)).toEqual([]);
      expect(found.filter((f) => f.code === 'rating-unknown' && f.ports.includes(`radio:${id}`)).map((f) => f.values.missing)).toContain('damageDbm');
    });
  }
});
