import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { identifyUsb, PRODUCTS, productById, takesSampleRate, tuningRange } from '../src/receivers/products';
import { HardwareError, readProduct } from '../src/receivers/read-product';

const folder = new URL('../src/receivers/', import.meta.url);
const v4 = productById('rtlsdr-blog-v4')!;
const hackrf = productById('hackrf-one')!;

describe('the products', () => {
  const files = readdirSync(folder).filter((f) => f.endsWith('.json'));
  it('are all in the list, under the name of their file', () => {
    expect(PRODUCTS.map((p) => `${p.id}.json`).sort()).toEqual(files.sort());
  });
  for (const file of files)
    it(`${file} keeps to the format, and every source is used`, () => {
      const text = readFileSync(new URL(file, folder), 'utf8');
      const product = readProduct(JSON.parse(text));
      for (const key of Object.keys(product.sources)) expect(product.modelSources.includes(key) || text.includes(`"source": "${key}"`), key).toBe(true);
    });
  it('have one generic product at most for each USB ID, and no two with the same names', () => {
    const keys = PRODUCTS.flatMap((p) => (p.usb?.ids ?? []).flatMap((i) => (p.generic ? ['generic'] : p.usb!.names?.value ? [Object.values(p.usb!.names.value).join('/')] : []).map((n) => `${i.vendorId}:${i.productId} ${n}`)));
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('readProduct', () => {
  const wrong = (change: (p: any) => void) => {
    const p = structuredClone(v4) as any;
    change(p);
    try { readProduct(p); } catch (e) { if (e instanceof HardwareError) return e.field; throw e; }
    return 'accepted';
  };
  it('refuses what would hide where a number comes from', () => {
    expect(wrong(() => {})).toBe('accepted');
    expect(wrong((p) => { delete p.radio.tuner.source; })).toBe('product.radio.tuner.source');
    expect(wrong((p) => { p.radio.tuner.source = 'rumor'; })).toBe('product.radio.tuner.source');
    expect(wrong((p) => { p.radio.tuner = { value: 'R828D', basis: 'assumed' }; })).toBe('product.radio.tuner.note');
    expect(wrong((p) => { p.radio.tuner.value = null; })).toBe('product.radio.tuner.basis');
    expect(wrong((p) => { p.radio.tuner.basis = 'not-stated'; })).toBe('product.radio.tuner.basis');
    expect(wrong((p) => { p.radio.tuning[0].basis = 'not-stated'; delete p.radio.tuning[0].source; })).toBe('product.radio.tuning[0].basis');
    expect(wrong((p) => { p.sources.datasheet.url = 'file:///home/data.pdf'; })).toBe('product.sources.datasheet.url');
  });
  it('refuses a wrong shape', () => {
    expect(wrong((p) => { p.radio.tunner = p.radio.tuner; })).toBe('product.radio.tunner');
    expect(wrong((p) => { delete p.radio.tuner; })).toBe('product.radio.tuner');
    expect(wrong((p) => { p.radio.tuning[0].minHz = 2e9; })).toBe('product.radio.tuning[0]');
    expect(wrong((p) => { p.usb.ids[0].vendorId = '0x0bda'; })).toBe('product.usb.ids[0].vendorId');
    expect(() => readProduct(null)).toThrow(HardwareError);
    expect(wrong((p) => { p.model.port = []; })).toBe('product.model.port');
    expect(wrong((p) => { p.model.ports = null; })).toBe('product.model.ports');
  });
});

describe('identifyUsb', () => {
  const rtl = { vendorId: '0BDA', productId: '2838' };
  it('goes by the names, and never guesses', () => {
    expect(identifyUsb({ ...rtl, manufacturer: 'RTLSDRBlog', product: 'Blog V4' })).toBe(v4);
    expect(identifyUsb({ ...rtl, manufacturer: 'RTLSDRBlog', product: 'Blog V4L' })?.id).toBe('rtlsdr-blog-v4l');
    for (const names of [{}, { manufacturer: 'Realtek', product: 'RTL2838UHIDIR' }, { manufacturer: 'Realtek', product: 'Blog V4' }]) expect(identifyUsb({ ...rtl, ...names })?.id).toBe('rtl2832u-generic');
    expect(identifyUsb({ vendorId: '1d50', productId: '6089' })).toBe(hackrf);
    expect(identifyUsb({ vendorId: '1234', productId: '5678' })).toBeNull();
  });
});

describe('tuningRange', () => {
  it('counts only the ways the software supports', () => {
    expect(tuningRange(v4, ['tuner', 'upconverter'])).toEqual({ minHz: 500_000, maxHz: 1_766_000_000 });
    expect(tuningRange(v4, ['tuner'])).toEqual({ minHz: 28_800_000, maxHz: 1_766_000_000 });
    expect(tuningRange(productById('rtlsdr-blog-v3')!, ['tuner', 'upconverter'])).toEqual({ minHz: 24_000_000, maxHz: 1_766_000_000 });
    expect(tuningRange(hackrf, ['direct-sampling'])).toBeNull();
  });
  it('gives nothing over a gap', () => {
    const gap = structuredClone(v4);
    gap.radio!.tuning[1]!.maxHz = 14e6;
    expect(tuningRange(gap, ['tuner', 'upconverter'])).toBeNull();
  });
});

describe('takesSampleRate', () => {
  const v3 = productById('rtlsdr-blog-v3')!;
  it('refuses the rates between two ranges, as the driver does', () => {
    for (const hz of [225_001, 300_000, 900_001, 2_400_000, 3_200_000]) expect(takesSampleRate(v3, hz), `${hz}`).toBe(true);
    for (const hz of [225_000, 300_001, 500_000, 900_000, 3_200_001]) expect(takesSampleRate(v3, hz), `${hz}`).toBe(false);
  });
  it('is null when the record does not state the rates', () => {
    const unknown = structuredClone(v3);
    unknown.radio!.sampleRatesHz.value = null;
    expect(takesSampleRate(unknown, 2_400_000)).toBeNull();
  });
});
