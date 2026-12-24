import type { Product } from '@klgs/equipment/receivers/product';
import { PRODUCTS, productById } from '@klgs/equipment/receivers/products';
import { describe, expect, it } from 'vitest';
import { KINDS, stationModel } from '../src/index';

describe('stationModel', () => {
  const known = Object.values(KINDS).flat() as string[];
  for (const product of PRODUCTS) it(`reads the connections of ${product.id}`, () => expect(known).toContain(stationModel(product).kind));
  it('refuses a wrong connection', () => {
    const v4 = productById('rtlsdr-blog-v4')!;
    const wrong: Product = { ...v4, model: { ...v4.model, ports: [{ id: 'SMA', conector: 'SMA' }] } };
    expect(() => stationModel(wrong)).toThrow(/conector/);
  });
});
