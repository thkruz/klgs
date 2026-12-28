import { findProduct } from '@klgs/equipment/hardware/products';
import { describe, expect, it } from 'vitest';
import { signalAtPort, stationModel, type Port } from '../src/index';

const port = (product: string, id: string): Port => stationModel(findProduct(product)!).ports.find((p) => p.id === id)!;
const signal = { signalClass: 'IF', levelDbm: -30, frequencyMHz: [1200, 1210] } as const;

describe('signalAtPort', () => {
  it('has nothing against a signal that the port is made for', () => {
    expect(signalAtPort(port('etl-22460', 'Splitter input'), signal)).toEqual({ unused: [], harm: 'none', limitDbm: 16, basis: 'stated' });
  });

  it('finds damage above the stated limit only', () => {
    const input = port('etl-22460', 'Splitter input');
    expect(signalAtPort(input, { ...signal, levelDbm: 16 }).harm).toBe('none');
    expect(signalAtPort(input, { ...signal, levelDbm: 16.1 })).toMatchObject({ harm: 'damage', limitDbm: 16, basis: 'stated' });
  });

  it('does not know what a signal into an output does', () => {
    expect(signalAtPort(port('radyne-dm240', 'Transmit IF out (J7)'), signal)).toMatchObject({ unused: ['output'], harm: 'unknown', limitDbm: null, basis: null });
  });

  const made = (over: Partial<Port>): Port => ({ ...port('etl-22460', 'Splitter input'), damageDbm: null, ...over });

  it('includes both frequency and power limits in the working range', () => {
    const p = made({ frequencyMHz: [1200, 1210], levelDbm: { min: -60, max: -20, nominal: null, basis: 'assumed' } });
    for (const levelDbm of [-60, -20]) {
      expect(signalAtPort(p, { ...signal, levelDbm })).toEqual({ unused: [], harm: 'none', limitDbm: -20, basis: 'assumed' });
    }
    for (const frequencyMHz of [[1199, 1210], [1200, 1211]] as const) {
      expect(signalAtPort(p, { ...signal, frequencyMHz })).toMatchObject({ unused: ['frequency'], harm: 'unknown' });
    }
  });

  it('takes the working range as safe where no damage level is known, and nothing above it', () => {
    const p = made({ levelDbm: { min: -60, max: -20, nominal: null, basis: 'assumed' } });
    expect(signalAtPort(p, signal)).toEqual({ unused: [], harm: 'none', limitDbm: -20, basis: 'assumed' });
    expect(signalAtPort(p, { ...signal, levelDbm: -10 })).toMatchObject({ unused: ['too-strong'], harm: 'unknown' });
    expect(signalAtPort(p, { ...signal, levelDbm: -70 })).toMatchObject({ unused: ['too-weak'], harm: 'none' });
    expect(signalAtPort(made({ levelDbm: null }), signal)).toMatchObject({ unused: [], harm: 'unknown' });
  });

  it('uses a limit outside the frequency range only to find damage', () => {
    const p = made({ damageDbm: 16, frequencyMHz: [950, 2150] });
    const reference = { signalClass: '10MHz', levelDbm: 10, frequencyMHz: [10, 10] } as const;
    expect(signalAtPort(p, reference)).toMatchObject({ unused: ['signal-class', 'frequency'], harm: 'unknown' });
    expect(signalAtPort(p, { ...reference, levelDbm: 20 }).harm).toBe('damage');
  });

  it('does not judge mains or an unknown port by a limit in dBm', () => {
    expect(signalAtPort(made({ damageDbm: 16 }), { signalClass: 'power', levelDbm: 60 })).toMatchObject({ unused: ['signal-class'], harm: 'unknown' });
    expect(signalAtPort(made({ damageDbm: 16, signalClass: null }), signal)).toMatchObject({ unused: [], harm: 'unknown' });
    expect(() => signalAtPort(made({}), { ...signal, levelDbm: Number.NaN })).toThrow(RangeError);
  });
});
