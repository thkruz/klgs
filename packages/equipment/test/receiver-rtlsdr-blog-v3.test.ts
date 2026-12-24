/**
 * Checks of the RTL-SDR Blog V3 profile against the bench measurement of 2026-12-18 (one unit, signal generator through
 * a 30 dB attenuator, about +-2 dB absolute) and the terminated-input measurement of 2026-12-17 (50-ohm terminator).
 * Synthetic input only. Tolerances are test tolerances; the reason for each is in the comment beside it.
 *
 * The sweep rows below are derived from the bench level sweep (antenna-port dBm from the generator, tone and rail
 * fraction measured at tuned 100 MHz): [dBm, tone dBFS (0 = full-scale complex tone), fraction of bytes on
 * a rail].
 */
import { fullScaleDbm, ownNoiseTotalDbfsHz, ReceiverFrontend, spurHeightDb } from 'rftk/rx-frontend';
import { describe, expect, it } from 'vitest';
import {
  RTLSDR_BLOG_V3,
  RTLSDR_V3_ANCHOR_DBFS_MINUS_DBM,
  RTLSDR_V3_FIXED_SPURS,
  RTLSDR_V3_GAIN_STEPS_DB,
  RTLSDR_V3_MEASURED_GAIN_DB,
} from '../src/receivers/rtlsdr-blog-v3';
import { bandMedianDb, decodeCu8, fmCarrier, makeGauss, psd } from './receiver-helpers';

const SWEEP: ReadonlyArray<{ gain: number; rows: ReadonlyArray<readonly [number, number, number]> }> = [
  {
    gain: 19.7,
    rows: [
      [-48, -4.98, 0],
      [-46, -2.93, 0],
      [-44, -1.02, 0],
      [-42, 0.35, 0.221],
      [-40, 1.05, 0.433],
      [-38, 1.24, 0.491],
      [-36, 1.25, 0.496],
    ],
  },
  {
    gain: 28,
    rows: [
      [-56, -4.53, 0],
      [-54, -2.51, 0],
      [-52, -0.62, 0],
      [-50, 0.8, 0.359],
      [-48, 1.14, 0.462],
      [-46, 1.25, 0.497],
      [-44, 1.3, 0.514],
      [-42, 1.32, 0.522],
      [-40, 1.34, 0.529],
      [-38, 1.35, 0.533],
      [-36, 1.35, 0.534],
    ],
  },
  {
    gain: 49.6,
    rows: [
      [-74, -4.98, 0],
      [-72, -1.84, 0],
      [-70, 0.19, 0.163],
      [-68, 0.98, 0.413],
      [-66, 1.19, 0.478],
      [-64, 1.27, 0.505],
      [-62, 1.31, 0.519],
      [-60, 1.34, 0.527],
      [-58, 1.35, 0.532],
      [-56, 1.35, 0.534],
      [-54, 1.35, 0.536],
      [-50, 1.35, 0.537],
      [-44, 1.34, 0.537],
      [-36, 1.34, 0.537],
    ],
  },
];

const FS = 2.048e6;

function rx(gainDb: number, centreHz: number, extra: Partial<ConstructorParameters<typeof ReceiverFrontend>[0]> = {}, seed = 3) {
  return new ReceiverFrontend({
    profile: RTLSDR_BLOG_V3,
    sampleRateHz: FS,
    centreHz,
    gainDb,
    seed,
    reference: { kind: 'dbm', fullScaleDbm: 0 },
    ...extra,
  });
}

/** A complex tone of `dbm` (input amplitude 1 = 0 dBm) at `offHz` from the centre, `n` samples. */
function tone(dbm: number, offHz: number, n: number, fs = FS): Float64Array {
  const a = Math.sqrt(10 ** (dbm / 10));
  const x = new Float64Array(2 * n);
  for (let i = 0; i < n; i++) {
    const w = (2 * Math.PI * offHz * i) / fs;
    x[2 * i] = a * Math.cos(w);
    x[2 * i + 1] = a * Math.sin(w);
  }
  return x;
}

/** Power (dBFS) of the line at `offHz` in decoded bytes, by coherent projection over `n` samples. */
function lineDbfs(b: Uint8Array, offHz: number, fs = FS): number {
  const n = b.length / 2;
  const y = decodeCu8(b);
  let re = 0;
  let im = 0;
  for (let i = 0; i < n; i++) {
    const w = (-2 * Math.PI * offHz * i) / fs;
    const c = Math.cos(w);
    const s = Math.sin(w);
    re += (y[2 * i] as number) * c - (y[2 * i + 1] as number) * s;
    im += (y[2 * i] as number) * s + (y[2 * i + 1] as number) * c;
  }
  return 20 * Math.log10(Math.hypot(re, im) / n);
}

function railFraction(b: Uint8Array): number {
  let r = 0;
  for (const v of b) if (v === 0 || v === 255) r++;
  return r / b.length;
}

/** The terminated measurement's estimator: Hann periodogram, 8192 points, median over |f| < 0.4 fs, dBFS/Hz. */
function floorDbfsHz(b: Uint8Array): number {
  return bandMedianDb(psd(decodeCu8(b), 8192, FS), FS, -0.4 * FS, 0.4 * FS);
}

describe('measured gain steps', () => {
  it('has 29 entries, one per label, starting at 0 dB and rising to about 50 dB', () => {
    expect(RTLSDR_V3_MEASURED_GAIN_DB.length).toBe(RTLSDR_V3_GAIN_STEPS_DB.length);
    expect(RTLSDR_V3_MEASURED_GAIN_DB.length).toBe(29);
    expect(RTLSDR_V3_MEASURED_GAIN_DB[0]).toBe(0);
    expect(RTLSDR_V3_MEASURED_GAIN_DB.at(-1)).toBeCloseTo(49.96, 2);
  });

  it('keeps labels 43.9 / 44.5 and 48.0 / 49.6 at the measured (equal) gain', () => {
    const g = (label: number) => RTLSDR_V3_MEASURED_GAIN_DB[RTLSDR_V3_GAIN_STEPS_DB.indexOf(label)] as number;
    expect(g(43.9)).toBe(g(44.5));
    expect(Math.abs(g(48.0) - g(49.6))).toBeLessThan(0.05);
    expect(g(2.7)).toBeCloseTo(8.28, 2);
  });

  it('uses the measured gain, not the label, for the full scale', () => {
    const f = (label: number) => fullScaleDbm(RTLSDR_BLOG_V3, label, 100e6).dbm;
    expect(f(0) - f(2.7)).toBeCloseTo(8.28, 9);
    expect(f(0) - f(49.6)).toBeCloseTo(49.96, 9);
    expect(f(43.9)).toBe(f(44.5));
  });
});

describe('absolute anchor', () => {
  it('puts a CW tone of P dBm at P + 42.9 dBFS at 100 MHz, label 19.7 (0.2 dB), through the whole chain', () => {
    expect(RTLSDR_V3_ANCHOR_DBFS_MINUS_DBM).toBeCloseTo(42.9, 1);
    const n = 65536;
    for (const dbm of [-90, -75, -60]) {
      const r = rx(19.7, 100e6, { stages: { frequencyError: false } });
      const got = lineDbfs(r.process(tone(dbm, 32e3, n)), 32e3);
      // The tone sits in the flat part of the passband.
      expect(Math.abs(got - (dbm + 42.9)), `${dbm} dBm: ${got.toFixed(2)} dBFS`).toBeLessThan(0.2);
    }
  });

  it('states the anchor and its uncertainty in the profile notes', () => {
    expect(RTLSDR_BLOG_V3.sources.fullScaleAnchor).toBe('calibrated');
    expect(RTLSDR_BLOG_V3.description).toContain('+/-2 dB');
  });
});

describe('frequency response', () => {
  const dbfs = (mhz: number) => rx(19.7, mhz * 1e6).dbfsOf(-60);
  it('reproduces the measured points relative to 100 MHz (they are the table)', () => {
    const ref = dbfs(100);
    for (const [mhz, want] of [
      [30, -3.65],
      [50, -4.7],
      [72, 0.34],
      [146, -0.87],
      [222, 1.8],
      [300, 3.93],
      [340, 3.81],
    ] as const) {
      expect(dbfs(mhz) - ref).toBeCloseTo(want, 6);
    }
  });

  it('interpolates linearly in dB between points', () => {
    const ref = dbfs(100);
    // 110 MHz is half way between 100 MHz (0) and 120 MHz (-0.67).
    expect(dbfs(110) - ref).toBeCloseTo(-0.335, 6);
    // 275 MHz is half way between 250 MHz (3.14) and 300 MHz (3.93).
    expect(dbfs(275) - ref).toBeCloseTo(3.535, 6);
  });

  it('holds the end values outside 30 to 340 MHz and says so in the full-scale metadata', () => {
    const ref = dbfs(100);
    expect(dbfs(28) - ref).toBeCloseTo(-3.65, 6);
    expect(dbfs(900) - ref).toBeCloseTo(3.81, 6);
    expect(rx(19.7, 100e6).fullScale().responseExtrapolated).toBe(false);
    expect(rx(19.7, 340e6).fullScale().responseExtrapolated).toBe(false);
    expect(rx(19.7, 900e6).fullScale().responseExtrapolated).toBe(true);
    expect(rx(19.7, 28e6).fullScale().responseExtrapolated).toBe(true);
  });
});

describe('own noise (terminated input)', () => {
  const n = 8192 * 128;
  const zero = new Float64Array(2 * n);
  const cases: ReadonlyArray<readonly [label: number, mhz: number, want: number]> = [
    [0, 435, -108.0],
    [0, 1700, -108.0],
    [0, 30, -107.9],
    [49.6, 435, -94.5],
    [49.6, 1700, -104.5],
    [49.6, 100, -97.3],
    [42.1, 222, -98.8],
    [36.4, 868, -103.2],
    [28.0, 1420, -106.9],
  ];
  for (const [label, mhz, want] of cases) {
    it(`reproduces ${want} dBFS/Hz at ${mhz} MHz, label ${label} (1.5 dB)`, () => {
      const got = floorDbfsHz(rx(label, mhz * 1e6).process(zero));
      expect(Math.abs(got - want), `${got.toFixed(2)} vs ${want}`).toBeLessThan(1.5);
    });
  }

  it('is converter-limited at the lowest step: about 0.49 LSB rms per branch', () => {
    const b = rx(0, 435e6).process(zero);
    const y = decodeCu8(b);
    let s = 0;
    let s2 = 0;
    for (let i = 0; i < y.length; i += 2) {
      s += y[i] as number;
      s2 += (y[i] as number) ** 2;
    }
    const m = s / (y.length / 2);
    const rms = Math.sqrt(s2 / (y.length / 2) - m * m) * 127.5;
    expect(rms).toBeGreaterThan(0.47);
    expect(rms).toBeLessThan(0.52);
  });

  it('interpolates between measured gains and between measured frequencies without leaving the neighbours', () => {
    const t = RTLSDR_BLOG_V3.ownNoise;
    if (t === undefined) throw new Error('no table');
    const f = (mhz: number, g: number) => ownNoiseTotalDbfsHz(t, mhz, g).dbfsHz;
    // gain axis: 28.0 label is 31.47 dB, 36.4 is 39.07; 35.0 sits between
    const lo = f(435, 31.47);
    const hi = f(435, 39.07);
    expect(f(435, 35)).toBeGreaterThan(lo);
    expect(f(435, 35)).toBeLessThan(hi);
    // 1000 MHz lies between the 915 and 1090 rows at the top step
    expect(f(1000, 49.96)).toBeLessThan(f(915, 49.96));
    expect(f(1000, 49.96)).toBeGreaterThan(f(1090, 49.96));
    expect(ownNoiseTotalDbfsHz(t, 10, 49.96).extrapolated).toBe(true);
    expect(ownNoiseTotalDbfsHz(t, 500, 49.96).extrapolated).toBe(false);
  });
});

describe('clipping against the bench level sweep', () => {
  const n = 65536;
  for (const { gain, rows } of SWEEP) {
    it(`single-tone default: tone within 0.8 dB and rails within 0.17 at label ${gain}, linear to the rails then hard clip`, () => {
      for (const [dbm, wantTone, wantRail] of rows) {
        const r = rx(gain, 100e6, { stages: { frequencyError: false } });
        const b = r.process(tone(dbm, -28e3, n));
        const got = lineDbfs(b, -28e3);
        const rail = railFraction(b);
        expect(Math.abs(got - wantTone), `label ${gain} ${dbm} dBm: tone ${got.toFixed(2)} vs ${wantTone}`).toBeLessThan(0.8);
        expect(Math.abs(rail - wantRail), `label ${gain} ${dbm} dBm: rails ${rail.toFixed(3)} vs ${wantRail}`).toBeLessThan(0.17);
      }
    });
  }

  it('saturates at +1.35 dBFS with about half the samples on the rails (within 0.1 dB and 0.02)', () => {
    const b = rx(49.6, 100e6, { stages: { frequencyError: false } }).process(tone(-40, -28e3, n));
    expect(Math.abs(lineDbfs(b, -28e3) - 1.35)).toBeLessThan(0.1);
    expect(Math.abs(railFraction(b) - 0.537)).toBeLessThan(0.02);
  });

  it('the broadband fit (c = 0.9) stays selectable and saturates lower with fewer rails, as before', () => {
    expect(RTLSDR_BLOG_V3.adcClipLevelBroadband).toBe(0.9);
    const b = rx(49.6, 100e6, { stages: { frequencyError: false }, clip: 'broadband' }).process(tone(-40, -28e3, n));
    const sat = lineDbfs(b, -28e3);
    expect(sat).toBeLessThan(1.0);
    expect(sat).toBeGreaterThan(0.4);
    expect(railFraction(b)).toBeLessThan(0.4);
  });

  // Synthetic FM carrier plus white noise. The wanted medians are from the unit receiving off-air, uncalibrated.
  it('with the broadband clip a wideband scene keeps its median envelope within 4 % at 32.8, 36.4 and 49.6 dB', () => {
    const nn = 240_000;
    const fs = 2.4e6;
    const full = fullScaleDbm(RTLSDR_BLOG_V3, 29.7, 100e6).dbm;
    const x = fmCarrier(nn, fs, 250e3, Math.sqrt(10 ** ((full - 5.4) / 10)), 75e3);
    const sigma = Math.sqrt(10 ** ((full - 12.7) / 10) / 2);
    const gauss = makeGauss(2024);
    for (let i = 0; i < x.length; i++) x[i] = (x[i] as number) + sigma * gauss();
    for (const [g, want] of [
      [32.8, 0.76],
      [36.4, 0.967],
      [49.6, 1.042],
    ] as const) {
      const r = new ReceiverFrontend({
        profile: RTLSDR_BLOG_V3,
        sampleRateHz: fs,
        centreHz: 100e6,
        gainDb: g,
        seed: 1,
        reference: { kind: 'dbm', fullScaleDbm: 0 },
        clip: 'broadband',
      });
      const y = decodeCu8(r.process(x));
      const env = new Float64Array(nn);
      for (let j = 0; j < nn; j++) env[j] = Math.hypot(y[2 * j] as number, y[2 * j + 1] as number);
      env.sort();
      const got = env[nn >> 1] as number;
      expect(Math.abs(got / want - 1), `gain ${g}: ${got.toFixed(3)} vs ${want}`).toBeLessThan(0.04);
    }
  });
});

describe('internal spurs', () => {
  const n = 65536;
  const zero = new Float64Array(2 * n);
  const noFe = { stages: { frequencyError: false } } as const;
  const enbw = 10 * Math.log10((1.5 * 2.048e6) / 8192);

  it('puts 446.400 MHz and 445.503 MHz lines at their measured height over the floor at label 49.6', () => {
    const b = rx(49.6, 446e6, noFe).process(zero);
    // floor at 446 MHz, top step: -94.83 dBFS/Hz; heights 30.0 and 23.6 dB in 375 Hz bins
    expect(Math.abs(lineDbfs(b, 0.4003e6) - (-94.83 + 30 + enbw))).toBeLessThan(0.7);
    expect(Math.abs(lineDbfs(b, -0.4973e6) - (-94.83 + 23.6 + enbw))).toBeLessThan(0.7);
  });

  it('follows the measured height against gain (446.4 MHz at labels 19.7 and 36.4)', () => {
    for (const [label, floor, h] of [
      [19.7, -107.48, 14.8],
      [36.4, -101.79, 25.4],
    ] as const) {
      const b = rx(label, 446e6, noFe).process(zero);
      // The 8-bit quantiser adds to the floor at low gain; the line is far above it.
      expect(Math.abs(lineDbfs(b, 0.4003e6) - (floor + h + enbw))).toBeLessThan(1.2);
    }
  });

  it('is absent at the lowest step (extrapolated height below 0 dB) and when the line is outside the passband', () => {
    expect(lineDbfs(rx(0, 446e6, noFe).process(zero), 0.4003e6)).toBeLessThan(-75);
    // tuned 100 MHz at the top step: no line at the same baseband offset
    expect(lineDbfs(rx(49.6, 100e6, noFe).process(zero), 0.4003e6)).toBeLessThan(-75);
    // tuned 444.5 MHz: 446.4 MHz is 1.9 MHz away, outside +-1.024 MHz
    expect(lineDbfs(rx(49.6, 444.5e6, noFe).process(zero), 1.9003e6 - FS)).toBeLessThan(-75);
  });

  it('puts the 1699.2 MHz line only at the two highest steps and the 1419.51 MHz line at every step', () => {
    const top = lineDbfs(rx(49.6, 1700e6, noFe).process(zero), -0.8e6);
    expect(Math.abs(top - (-104.47 + 9.3 + enbw))).toBeLessThan(2);
    expect(lineDbfs(rx(28.0, 1700e6, noFe).process(zero), -0.8e6)).toBeLessThan(-75);
    for (const [label, floor, h] of [
      [12.5, -107.97, 12],
      [36.4, -105.77, 9.3],
    ] as const) {
      expect(Math.abs(lineDbfs(rx(label, 1420e6, noFe).process(zero), -0.4885e6) - (floor + h + enbw))).toBeLessThan(2.5);
    }
  });

  it('takes the spur phases from the seed: same seed identical bytes, another seed differs', () => {
    const a = rx(49.6, 446e6, {}, 7).process(zero.subarray(0, 8192));
    const b = rx(49.6, 446e6, {}, 7).process(zero.subarray(0, 8192));
    const c = rx(49.6, 446e6, {}, 8).process(zero.subarray(0, 8192));
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
    expect(Buffer.from(a).equals(Buffer.from(c))).toBe(false);
  });

  it('heights come from the table: spurHeightDb at the measured gains', () => {
    const s = RTLSDR_V3_FIXED_SPURS[0];
    if (s === undefined) throw new Error('no spur');
    expect(spurHeightDb(s, 49.96)).toBeCloseTo(30, 9);
    expect(spurHeightDb(s, 23.42)).toBeCloseTo(14.8, 9);
    expect(spurHeightDb(s, 0)).toBeNull();
  });

  it('direct sampling: lines at +-256 kHz (one eighth of the sample rate) at -74.3 dBFS', () => {
    const r = new ReceiverFrontend({
      profile: RTLSDR_BLOG_V3,
      sampleRateHz: FS,
      centreHz: 7.1e6,
      mode: 'direct-q',
      seed: 3,
      reference: { kind: 'dbm', fullScaleDbm: 0 },
      stages: { frequencyError: false },
    });
    const b = r.process(zero);
    expect(Math.abs(lineDbfs(b, 256e3) - -74.3)).toBeLessThan(2.5);
    expect(Math.abs(lineDbfs(b, -256e3) - -74.3)).toBeLessThan(2.5);
    // one eighth of the sample rate scales with the rate
    const r2 = new ReceiverFrontend({
      profile: RTLSDR_BLOG_V3,
      sampleRateHz: 1.024e6,
      centreHz: 7.1e6,
      mode: 'direct-q',
      seed: 3,
      reference: { kind: 'dbm', fullScaleDbm: 0 },
      stages: { frequencyError: false },
    });
    expect(Math.abs(lineDbfs(r2.process(zero), 128e3, 1.024e6) - -74.3)).toBeLessThan(2.5);
  });
});

describe('determinism with the measured profile', () => {
  it('gives byte-identical output for a fixed seed whatever the block sizes (spurs, noise, clip, drift on)', () => {
    const n = 40_000;
    const x = tone(-60, 100e3, n);
    const whole = rx(49.6, 446e6, {}, 99).process(x);
    const parts = rx(49.6, 446e6, {}, 99);
    const out = new Uint8Array(2 * n);
    let o = 0;
    for (const len of [1, 4095, 7, 20000, 40000 - 1 - 4095 - 7 - 20000]) {
      const piece = parts.process(x.subarray(2 * o, 2 * (o + len)));
      out.set(piece, 2 * o);
      o += len;
    }
    expect(Buffer.from(out).equals(Buffer.from(whole))).toBe(true);
    const again = rx(49.6, 446e6, {}, 99).process(x);
    expect(Buffer.from(again).equals(Buffer.from(whole))).toBe(true);
  });
});
