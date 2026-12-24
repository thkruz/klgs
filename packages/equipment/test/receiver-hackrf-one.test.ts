/**
 * HackRF One profile. Expected values are worked by hand from the documents named in `src/receivers/hackrf-one.ts` (arithmetic in the
 * comments), not produced by the package. No measurement of a real unit exists, so nothing here checks accuracy.
 */
import { ReceiverFrontend, type StageSwitches } from 'rftk/rx-frontend';
import { describe, expect, it } from 'vitest';
import {
  HACKRF_ONE,
  HACKRF_ONE_ESTIMATES,
  HACKRF_ONE_FILTER_BANDWIDTHS_HZ,
  HACKRF_ONE_LNA_STEPS_DB,
  HACKRF_ONE_VGA_STEPS_DB,
  hackrfOneAmpGainDb,
  hackrfOneCascade,
  hackrfOneDefaultFilterHz,
  hackrfOneFilterResponseDb,
  hackrfOneFullScaleDbm,
  hackrfOneInputLimits,
  hackrfOneProfile,
  hackrfOneRfPath,
  snapHackrfOneGains,
} from '../src/receivers/hackrf-one';
import { bandMeanDb, decodeCu8, psd } from './receiver-helpers';

const FS = 10e6;
const N = 1 << 17;

const ONLY = (on: Partial<StageSwitches>): StageSwitches => ({
  gain: false,
  frequencyError: false,
  drift: false,
  spurs: false,
  frontEndNoise: false,
  adcNoise: false,
  limiter: false,
  passband: false,
  dcOffset: false,
  image: false,
  rails: false,
  ...on,
});

function tone(n: number, cyclesPerSample: number, amp: number): Float64Array {
  const x = new Float64Array(2 * n);
  for (let k = 0; k < n; k++) {
    x[2 * k] = amp * Math.cos(2 * Math.PI * cyclesPerSample * k);
    x[2 * k + 1] = amp * Math.sin(2 * Math.PI * cyclesPerSample * k);
  }
  return x;
}

/** Complex amplitude of a line, by correlation. */
function lineDb(y: Float64Array, cyclesPerSample: number): number {
  const n = y.length / 2;
  let re = 0;
  let im = 0;
  for (let k = 0; k < n; k++) {
    const c = Math.cos(2 * Math.PI * cyclesPerSample * k);
    const s = Math.sin(2 * Math.PI * cyclesPerSample * k);
    re += (y[2 * k] as number) * c + (y[2 * k + 1] as number) * s;
    im += (y[2 * k + 1] as number) * c - (y[2 * k] as number) * s;
  }
  return 20 * Math.log10(Math.hypot(re, im) / n);
}

describe('controls', () => {
  it('has the documented gain steps', () => {
    expect(HACKRF_ONE_LNA_STEPS_DB).toEqual([0, 8, 16, 24, 32, 40]);
    expect(HACKRF_ONE_VGA_STEPS_DB).toHaveLength(32);
    expect(HACKRF_ONE_VGA_STEPS_DB.at(-1)).toBe(62);
  });

  it('rounds gains down and refuses values outside the range', () => {
    expect(snapHackrfOneGains({ ampOn: true, lnaDb: 23.9, vgaDb: 21 })).toEqual({ ampOn: true, lnaDb: 16, vgaDb: 20 });
    expect(() => snapHackrfOneGains({ ampOn: false, lnaDb: 41, vgaDb: 0 })).toThrow(RangeError);
    expect(() => snapHackrfOneGains({ ampOn: false, lnaDb: 0, vgaDb: 63 })).toThrow(RangeError);
    expect(() => snapHackrfOneGains({ ampOn: false, lnaDb: Number.NaN, vgaDb: 0 })).toThrow(RangeError);
    expect(() => snapHackrfOneGains({ ampOn: false, lnaDb: -1, vgaDb: 0 })).toThrow(RangeError);
  });

  it('picks the widest filter up to 3/4 of the sample rate', () => {
    expect(hackrfOneDefaultFilterHz(20e6)).toBe(15e6);
    expect(hackrfOneDefaultFilterHz(10e6)).toBe(7e6); // 7.5 MHz limit
    expect(hackrfOneDefaultFilterHz(8e6)).toBe(6e6); // equal to the limit
    expect(hackrfOneDefaultFilterHz(2e6)).toBe(1.75e6); // nothing fits 1.5 MHz: narrowest
  });

  it('selects the RF path and transceiver frequency of the firmware', () => {
    expect(hackrfOneRfPath(700e6)).toEqual({ path: 'low-pass', ifHz: 2550e6 });
    expect(hackrfOneRfPath(2170e6 - 1).path).toBe('low-pass');
    expect(hackrfOneRfPath(2170e6)).toEqual({ path: 'bypass', ifHz: 2170e6 });
    expect(hackrfOneRfPath(2740e6)).toEqual({ path: 'high-pass', ifHz: 2170e6 });
    expect(hackrfOneRfPath(3600e6).ifHz).toBe(2350e6);
    expect(hackrfOneRfPath(5100e6).ifHz).toBe(2500e6);
    expect(hackrfOneRfPath(6000e6).ifHz).toBeCloseTo(2600e6, 0);
    expect(() => hackrfOneRfPath(0.9e6)).toThrow(RangeError);
    expect(() => hackrfOneRfPath(6.1e9)).toThrow(RangeError);
    expect(() => hackrfOneRfPath(Number.NaN)).toThrow(RangeError);
  });
});

describe('levels', () => {
  // 2400 MHz, straight through: 3 x (0.4 + 0.08 x 2.4) + (0.38 + 0.05 x 2.4) + 0.8 = 3.076 dB loss ahead of 2.3 dB.
  it('adds the loss to the transceiver noise figure in the straight path', () => {
    const c = hackrfOneCascade({ centreHz: 2400e6, ampOn: false, lnaDb: 40 });
    expect(c.rfGainDb).toBeCloseTo(-3.076, 6);
    expect(c.noiseFigureDb).toBeCloseTo(5.376, 6);
    expect(c.extrapolated).toBe(false);
  });

  // 100 MHz: 3.764 dB loss, mixer 11 dB / -4.5 dB, 1.8236 dB loss, transceiver 2.3 dB:
  // 3.764 + 10 log10(12.5893 + (10^0.41236 - 1) / 0.35481) = 16.082 dB.
  // Amplifier (3 dB, 12.685 dB) after 0.408 dB: 0.408 + 10 log10(1.99526 + (10^1.56744 - 1) / 18.557) = 6.354 dB.
  it('follows the cascade formula through the mixer, with and without the amplifier', () => {
    const off = hackrfOneCascade({ centreHz: 100e6, ampOn: false, lnaDb: 40 });
    expect(off.noiseFigureDb).toBeCloseTo(16.082, 2);
    expect(off.rfGainDb).toBeCloseTo(-10.088, 2);
    const on = hackrfOneCascade({ centreHz: 100e6, ampOn: true, lnaDb: 40 });
    expect(on.noiseFigureDb).toBeCloseTo(6.354, 2);
    expect(on.rfGainDb - off.rfGainDb).toBeCloseTo(12.685, 6);
  });

  // 0.512 V peak in 50 ohm = 4.185 dBm; minus 99 dB plus 3.076 dB.
  it('puts full scale at the converter range divided by the gain', () => {
    expect(hackrfOneFullScaleDbm(2400e6, { ampOn: false, lnaDb: 40, vgaDb: 62 })).toBeCloseTo(-91.739, 2);
    expect(hackrfOneFullScaleDbm(2400e6, { ampOn: false, lnaDb: 16, vgaDb: 16 })).toBeCloseTo(-91.739 + 24 + 46, 2);
  });

  it('keeps the amplifier near the documented 11 dB and falling with frequency', () => {
    expect(hackrfOneAmpGainDb(100e6)).toBeLessThan(13);
    expect(hackrfOneAmpGainDb(6e9)).toBeGreaterThan(10);
    expect(hackrfOneAmpGainDb(6e9)).toBeLessThan(hackrfOneAmpGainDb(1e9));
  });

  it('flags frequencies where a chip is outside its specified range', () => {
    const flag = (centreHz: number, ampOn: boolean) => hackrfOneCascade({ centreHz, ampOn, lnaDb: 40 }).extrapolated;
    expect(flag(10e6, false)).toBe(true);
    expect(flag(50e6, false)).toBe(false);
    expect(flag(50e6, true)).toBe(true);
    expect(flag(5e9, false)).toBe(true);
  });

  it('names the stage that overloads first', () => {
    // LNA 40 at 2400 MHz: the transceiver compresses at -37 + 3.076 dBm; full scale at VGA 0 is 62 dB above -91.739.
    const low = hackrfOneInputLimits(2400e6, { ampOn: false, lnaDb: 40, vgaDb: 0 });
    expect(low.first.stage).toBe('transceiver');
    expect(low.first.dbm).toBeCloseTo(-33.924, 3);
    expect(low.dbm.mixer).toBeNull();
    expect(low.dbm.amplifier).toBeNull();
    const high = hackrfOneInputLimits(2400e6, { ampOn: false, lnaDb: 40, vgaDb: 30 });
    expect(high.first.stage).toBe('converter');
    // Amplifier at 100 MHz: 14.9 + 1 - 12.685 + 0.408 = 3.623 dBm.
    expect(hackrfOneInputLimits(100e6, { ampOn: true, lnaDb: 0, vgaDb: 0 }).dbm.amplifier).toBeCloseTo(3.623, 3);
    expect(low.damageDbm).toBe(-5);
  });

  it('holds over the whole control range', () => {
    // 200 seeded draws (xorshift32), after the ends of the range and the RF path boundaries with every LNA step.
    let s = 20261223;
    const next = (): number => {
      s ^= s << 13;
      s >>>= 0;
      s ^= s >>> 17;
      s ^= s << 5;
      s >>>= 0;
      return s / 4294967296;
    };
    const pick = (values: readonly number[]): number => values[Math.floor(next() * values.length)] as number;
    const settings: { centreHz: number; lnaDb: number; vgaDb: number }[] = [];
    for (const centreHz of [1e6, 2170e6 - 1, 2170e6, 2740e6 - 1, 2740e6, 3600e6, 5100e6, 6e9])
      for (const lnaDb of HACKRF_ONE_LNA_STEPS_DB) settings.push({ centreHz, lnaDb, vgaDb: pick(HACKRF_ONE_VGA_STEPS_DB) });
    for (let i = 0; i < 200; i++) {
      settings.push({ centreHz: 1e6 + next() * (6e9 - 1e6), lnaDb: pick(HACKRF_ONE_LNA_STEPS_DB), vgaDb: pick(HACKRF_ONE_VGA_STEPS_DB) });
    }
    for (const { centreHz, lnaDb, vgaDb } of settings) {
      const at = `${centreHz} Hz, LNA ${lnaDb}, VGA ${vgaDb}`;
      const off = hackrfOneCascade({ centreHz, ampOn: false, lnaDb });
      const on = hackrfOneCascade({ centreHz, ampOn: true, lnaDb });
      expect(on.noiseFigureDb, at).toBeLessThan(off.noiseFigureDb);
      expect(off.noiseFigureDb, at).toBeGreaterThan(-off.rfGainDb);
      if (lnaDb > 0) expect(off.noiseFigureDb, at).toBeLessThan(hackrfOneCascade({ centreHz, ampOn: false, lnaDb: lnaDb - 8 }).noiseFigureDb);
      const { ifHz } = hackrfOneRfPath(centreHz);
      expect(ifHz, at).toBeGreaterThanOrEqual(2170e6);
      expect(ifHz, at).toBeLessThanOrEqual(2740e6);
      const limits = hackrfOneInputLimits(centreHz, { ampOn: true, lnaDb, vgaDb });
      for (const v of Object.values(limits.dbm)) if (v !== null) expect(v, at).toBeGreaterThanOrEqual(limits.first.dbm);
    }
  });
});

describe('baseband filter', () => {
  it('stays within the stated distance of the documented points', () => {
    const at = (mhz: number) => -hackrfOneFilterResponseDb(10e6, mhz * 1e6);
    for (const [mhz, db] of [
      [6.7, 7],
      [15, 57],
      [20, 75],
      [45, 90],
    ] as const) {
      expect(Math.abs(at(mhz) - db)).toBeLessThan(3);
    }
    expect(Math.abs(-hackrfOneFilterResponseDb(1.75e6, 1e6) - 4)).toBeLessThan(3);
    expect(Math.abs(-hackrfOneFilterResponseDb(1.75e6, 2e6) - 33)).toBeLessThan(6.5);
  });

  it('is 0 dB at the centre, symmetric, monotonic and only defined for real settings', () => {
    for (const bw of HACKRF_ONE_FILTER_BANDWIDTHS_HZ) {
      expect(hackrfOneFilterResponseDb(bw, 0)).toBeCloseTo(0, 12);
      expect(hackrfOneFilterResponseDb(bw, -bw)).toBe(hackrfOneFilterResponseDb(bw, bw));
      expect(hackrfOneFilterResponseDb(bw, bw)).toBeLessThan(hackrfOneFilterResponseDb(bw, bw / 2));
    }
    expect(() => hackrfOneFilterResponseDb(4e6, 0)).toThrow(RangeError);
  });
});

describe('profile in the sample chain', () => {
  const base = { centreHz: 2400e6, sampleRateHz: FS, ampOn: false, lnaDb: 40 };
  const make = (gainDb: number, stages: StageSwitches, fullScaleDbm = -60) =>
    new ReceiverFrontend({
      profile: hackrfOneProfile(base),
      sampleRateHz: FS,
      centreHz: base.centreHz,
      gainDb,
      seed: 7,
      reference: { kind: 'dbm', fullScaleDbm },
      stages,
    });

  it('is provisional, claims nothing measured and keeps every estimate inside its range', () => {
    expect(HACKRF_ONE.provisional).toBe(true);
    expect(Object.values(HACKRF_ONE.sources)).not.toContain('measured');
    expect(Object.values(HACKRF_ONE.sources)).not.toContain('calibrated');
    for (const e of Object.values(HACKRF_ONE_ESTIMATES)) {
      expect(e.low).toBeLessThanOrEqual(e.value);
      expect(e.high).toBeGreaterThanOrEqual(e.value);
      expect(e.basis.length).toBeGreaterThan(10);
    }
  });

  it('rejects rates and settings the radio does not have, and direct sampling', () => {
    expect(() => hackrfOneProfile({ ...base, sampleRateHz: 1.9e6 })).toThrow(RangeError);
    expect(() => hackrfOneProfile({ ...base, sampleRateHz: 21e6 })).toThrow(RangeError);
    expect(() => hackrfOneProfile({ ...base, filterHz: 4e6 })).toThrow(RangeError);
    expect(
      () =>
        new ReceiverFrontend({
          profile: HACKRF_ONE,
          sampleRateHz: FS,
          centreHz: 10e6,
          mode: 'direct-q',
          seed: 1,
          reference: { kind: 'dbm', fullScaleDbm: 0 },
        }),
    ).toThrow(RangeError);
  });

  it('puts a tone at its level over full scale, and its image 44 dB below', () => {
    // Input -60 dBm; full scale at VGA 20 is -91.739 + 42 = -49.739 dBm: -10.261 dBFS.
    const y = make(20, ONLY({ gain: true, image: true })).processFloat(tone(4096, 256 / 4096, 1));
    expect(lineDb(y, 256 / 4096)).toBeCloseTo(-10.261, 2);
    expect(lineDb(y, -256 / 4096)).toBeCloseTo(-54.261, 2);
  });

  it('gives thermal noise plus noise figure at high gain', () => {
    // -173.975 + 5.376 = -168.599 dBm/Hz; full scale at VGA 40 is -69.739 dBm: -98.86 dBFS/Hz, 20 dB over the converter.
    const bytes = make(40, ONLY({ gain: true, frontEndNoise: true, adcNoise: true, passband: true, rails: true })).process(
      new Float64Array(2 * N),
    );
    const p = psd(decodeCu8(bytes), 4096, FS);
    expect(bandMeanDb(p, FS, 0.3e6, 1.5e6)).toBeCloseTo(-98.86, 0);
  });

  it('gives the data-sheet converter noise at low gain', () => {
    // 48.6 dB below a tone at -0.5 dBFS: 0.5 x 10^-4.91 = 6.15e-6 per branch, 0.316 LSB rms.
    // A dither offset averages the 8-bit steps, which a noise this small does not do by itself.
    const n = 4096;
    let sum = 0;
    for (let k = 0; k < 16; k++) {
      const rx = make(0, ONLY({ adcNoise: true }));
      const x = new Float64Array(2 * n).fill((k + 0.5) / 16 / 127.5);
      rx.setReference({ kind: 'scale', scale: 1 });
      const y = decodeCu8(rx.process(x));
      for (let j = 0; j < y.length; j++) sum += ((y[j] as number) - (x[j] as number)) ** 2;
    }
    expect(Math.sqrt(sum / (16 * 2 * n)) * 127.5).toBeCloseTo(0.316, 2);
  });

  it('shows a center spike from the converter offset', () => {
    const y = make(0, ONLY({ dcOffset: true })).processFloat(new Float64Array(2 * 1024));
    // 0.66 LSB on both branches: 20 log10(0.66 sqrt(2) / 127.5) = -42.71 dBFS.
    expect(lineDb(y, 0)).toBeCloseTo(-42.71, 2);
  });

  it('clips each branch at the rails without an envelope limit', () => {
    // 20 dB over full scale: |cos| > 0.1 for 1 - (2 / pi) asin(0.1) = 93.6 % of the time.
    const rx = make(20, ONLY({ gain: true, limiter: true, rails: true }), -29.739);
    const n = 8192;
    rx.process(tone(n, 1021 / 8192, 1));
    expect(rx.stats.railBytes / (2 * n)).toBeCloseTo(0.936, 2);
  });

  it('works in the frontend at every corner of the controls', () => {
    for (const centreHz of [1e6, 100e6, 2400e6, 6e9])
      for (const sampleRateHz of [2e6, 20e6])
        for (const ampOn of [false, true])
          for (const lnaDb of [0, 40])
            for (const gainDb of [0, 62]) {
              const profile = hackrfOneProfile({ centreHz, sampleRateHz, ampOn, lnaDb });
              const rx = new ReceiverFrontend({
                profile,
                sampleRateHz,
                centreHz,
                gainDb,
                seed: 3,
                reference: { kind: 'dbm', fullScaleDbm: -80 },
              });
              const y = rx.processFloat(tone(256, 0.05, 1));
              expect(y.every(Number.isFinite)).toBe(true);
            }
  });
});
