import { describe, expect, it } from 'vitest';
import { findProduct, HARDWARE, listProducts } from '../src/hardware/products';
import { PRODUCTS } from '../src/receivers/products';
import { readProduct } from '../src/receivers/read-product';

describe('equipment records', () => {
  it.each(HARDWARE.map((p) => [p.id, p] as const))('%s follows the format', (id, product) => {
    expect(readProduct(structuredClone(product))).toEqual(product);
    expect(findProduct(id)).toBe(product);
    // No record names a public address, so none may claim a source.
    expect(product.sources).toEqual({});
    expect(product.modelSources).toEqual([]);
    expect(product.document).toBeTruthy();
  });

  it('names a source or a document wherever it says that a value is stated', () => {
    const stated = (v: unknown): boolean => typeof v === 'object' && v !== null
      && Object.entries(v).some(([k, x]) => (/basis/i.test(k) && JSON.stringify(x).includes('"stated"')) || stated(x));
    const bare = listProducts().filter((p) => stated(p) && !Object.keys(p.sources).length && !p.document);
    expect(bare.map((p) => p.id)).toEqual([]);
  });

  it('holds nothing that follows from one station', () => {
    const ifPorts = (findProduct('orbital-rsslna-1-1-c')!.model.ports as { id: string; frequencyMHz: unknown }[]).filter((p) => p.id.startsWith('IF '));
    expect(ifPorts.map((p) => p.frequencyMHz)).toEqual([null, null, null]);
  });

  it('gives the waveguide switch as it is delivered, with port 3 shorted', () => {
    const { ports, paths } = findProduct('fairview-fmwgs6025')!.model as { ports: { id: string; required: boolean }[]; paths: { from: string; to: string }[] };
    expect(ports.find((p) => p.id === 'Port 3')!.required).toBe(false);
    expect(paths.map((p) => [p.from, p.to])).toEqual([['Port 1', 'Port 2'], ['Port 1', 'Port 4']]);
  });

  it('warns that the amplifier connectors are those of the sister model', () => {
    expect(findProduct('cpi-t22ci')!.model.notes).toContain('TL22CI');
  });

  it('lists radios and equipment with one id each, and the kind of each', () => {
    const all = listProducts();
    expect(HARDWARE).toHaveLength(42);
    expect(all).toHaveLength(PRODUCTS.length + HARDWARE.length);
    expect(new Set(all.map((p) => p.id)).size).toBe(all.length);
    expect(PRODUCTS.every((p) => findProduct(p.id) === p && p.category === 'sdr')).toBe(true);
    expect(HARDWARE.some((p) => p.category === 'sdr')).toBe(false);
    expect(findProduct('mini-circuits-bw-n20w5')?.category).toBe('attenuator');
    expect(findProduct('no-such-product')).toBeNull();
  });

  it('says of every mains inlet what the unit takes, or that the maker does not say', () => {
    type Mains = { role: string; watts?: number | null; wattsKind?: string };
    const inlets = HARDWARE.flatMap((p) => (p.model.ports as { id: string; connector: string | null; mains?: Mains; notes?: string }[])
      .filter((x) => /mains inlet|cord, NEMA/.test(x.connector ?? '')).map((x) => ({ at: `${p.id}:${x.id}`, ...x })));
    expect(inlets.length).toBeGreaterThan(20);
    expect(inlets.filter((x) => x.mains?.role !== 'needs' || x.mains.watts === undefined).map((x) => x.at)).toEqual([]);
    // A number without its kind cannot be told from the rating of a power supply.
    expect(inlets.filter((x) => (x.mains!.watts === null) !== (x.mains!.wattsKind === undefined)).map((x) => x.at)).toEqual([]);
  });

  it('refuses a category that the format does not have', () => {
    expect(() => readProduct({ ...structuredClone(HARDWARE[0]!), category: 'toaster' })).toThrow('product.category');
  });
});
