import { productById } from '@klgs/equipment/receivers/products';
import { describe, expect, it } from 'vitest';
import { receiverCapabilities } from '../src/product-source';

const hackrf = productById('hackrf-one')!;

describe('receiverCapabilities', () => {
  const loss = { device: 'none', transport: 'detected', application: 'exact' } as const;
  it('describes the real and the simulated radio alike', () => {
    const real = receiverCapabilities(hackrf, { live: true, ways: ['tuner'], lockedStages: ['amp'], loss })!;
    const simulated = receiverCapabilities(hackrf, { live: false, ways: ['tuner'], lockedStages: ['amp'], loss })!;
    expect({ ...simulated, live: true, deterministic: false }).toEqual(real);
    expect(real.tuneRangeHz).toEqual([1e6, 6e9]);
    expect(real.gainStages.map((s) => [s.name, s.maxDb, s.stepDb, s.locked ?? false])).toEqual([['amp', 11, 11, true], ['lna', 40, 8, false], ['vga', 62, 2, false]]);
  });
  it('keeps the gap between the sample rates and the uneven gain steps', () => {
    const v3 = productById('rtlsdr-blog-v3')!;
    const { sampleRatesHz, gainStages } = receiverCapabilities(v3, { live: true, ways: ['tuner'], loss })!;
    expect(sampleRatesHz).toEqual([{ min: 225_001, max: 300_000 }, { min: 900_001, max: 3_200_000 }]);
    expect(gainStages[0]!.stepDb).toBeNull();
    expect(gainStages[0]!.stepsDb).toHaveLength(29);
    expect(gainStages[0]!.stepsDb!.slice(0, 3)).toEqual([0, 0.9, 1.4]);
    expect(receiverCapabilities(hackrf, { live: true, ways: ['tuner'], loss })!.sampleRatesHz).toEqual({ min: 2e6, max: 20e6 });
  });
  it('recognizes uniform gain spacing in unsorted settings with a nonzero minimum', () => {
    const product = structuredClone(hackrf);
    const stepsDb = [10, 4, 7, 13];
    product.radio!.gainStages.value = [{ name: 'amp', stepsDb }];
    const caps = receiverCapabilities(product, { live: false, ways: ['tuner'], loss });
    expect(caps?.gainStages).toEqual([{ name: 'amp', minDb: 4, maxDb: 13, stepDb: 3 }]);
    expect(stepsDb).toEqual([10, 4, 7, 13]);
  });
  it('gives nothing when a needed value is not known', () => {
    const p = structuredClone(hackrf);
    p.radio!.sampleRatesHz = { value: null, basis: 'not-stated' };
    expect(receiverCapabilities(p, { live: true, ways: ['tuner'], loss })).toBeNull();
    expect(receiverCapabilities(hackrf, { live: true, ways: [], loss })).toBeNull();
  });
});
