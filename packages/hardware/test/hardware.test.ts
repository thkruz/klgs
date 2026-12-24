import { readdirSync, readFileSync } from 'node:fs';
import { KINDS } from '@klgs/station-plan';
import { describe, expect, it } from 'vitest';
import { identifyUsb, PRODUCTS, productById, tuningRange } from '../src/index';
import { HardwareError, readProduct, stationModel } from '../src/read';
import { receiverCapabilities } from '../src/source';

const folder = new URL('../products/', import.meta.url);
const v4 = productById('rtl-sdr-blog-v4')!;
const hackrf = productById('hackrf-one')!;
const known = Object.values(KINDS).flat() as string[];

describe('the products', () => {
  const files = readdirSync(folder);
  it('are all in the list, under the name of their file', () => {
    expect(PRODUCTS.map((p) => `${p.id}.json`).sort()).toEqual(files.sort());
  });
  for (const file of files)
    it(`${file} keeps to the format, and every source is used`, () => {
      const text = readFileSync(new URL(file, folder), 'utf8');
      const product = readProduct(JSON.parse(text));
      expect(known).toContain(stationModel(product).kind);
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
    expect(() => readProduct({ ...v4, model: { ...v4.model, ports: [{ id: 'SMA', conector: 'SMA' }] } })).toThrow(/conector/);
  });
});

describe('identifyUsb', () => {
  const rtl = { vendorId: '0BDA', productId: '2838' };
  it('goes by the names, and never guesses', () => {
    expect(identifyUsb({ ...rtl, manufacturer: 'RTLSDRBlog', product: 'Blog V4' })).toBe(v4);
    expect(identifyUsb({ ...rtl, manufacturer: 'RTLSDRBlog', product: 'Blog V4L' })?.id).toBe('rtl-sdr-blog-v4l');
    for (const names of [{}, { manufacturer: 'Realtek', product: 'RTL2838UHIDIR' }, { manufacturer: 'Realtek', product: 'Blog V4' }]) expect(identifyUsb({ ...rtl, ...names })?.id).toBe('rtl2832u-generic');
    expect(identifyUsb({ vendorId: '1d50', productId: '6089' })).toBe(hackrf);
    expect(identifyUsb({ vendorId: '1234', productId: '5678' })).toBeNull();
  });
});

describe('tuningRange', () => {
  it('counts only the ways the software supports', () => {
    expect(tuningRange(v4, ['tuner', 'upconverter'])).toEqual({ minHz: 500_000, maxHz: 1_766_000_000 });
    expect(tuningRange(v4, ['tuner'])).toEqual({ minHz: 28_800_000, maxHz: 1_766_000_000 });
    expect(tuningRange(productById('rtl-sdr-blog-v3')!, ['tuner', 'upconverter'])).toEqual({ minHz: 24_000_000, maxHz: 1_766_000_000 });
    expect(tuningRange(hackrf, ['direct-sampling'])).toBeNull();
  });
  it('gives nothing over a gap', () => {
    const gap = structuredClone(v4);
    gap.radio!.tuning[1]!.maxHz = 14e6;
    expect(tuningRange(gap, ['tuner', 'upconverter'])).toBeNull();
  });
});

describe('receiverCapabilities', () => {
  const loss = { device: 'none', transport: 'detected', application: 'exact' } as const;
  it('describes the real and the simulated radio alike', () => {
    const real = receiverCapabilities(hackrf, { live: true, ways: ['tuner'], lockedStages: ['amp'], loss })!;
    const simulated = receiverCapabilities(hackrf, { live: false, ways: ['tuner'], lockedStages: ['amp'], loss })!;
    expect({ ...simulated, live: true, deterministic: false }).toEqual(real);
    expect(real.tuneRangeHz).toEqual([1e6, 6e9]);
    expect(real.gainStages.map((s) => [s.name, s.maxDb, s.stepDb, s.locked ?? false])).toEqual([['amp', 11, 11, true], ['lna', 40, 8, false], ['vga', 62, 2, false]]);
  });
  it('gives nothing when a needed value is not known', () => {
    const p = structuredClone(hackrf);
    p.radio!.sampleRatesHz = { value: null, basis: 'not-stated' };
    expect(receiverCapabilities(p, { live: true, ways: ['tuner'], loss })).toBeNull();
    expect(receiverCapabilities(hackrf, { live: true, ways: [], loss })).toBeNull();
  });
});
