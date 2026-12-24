import { fnv1a, randomStreams } from '@klgs/equipment';
import { describe, expect, it } from 'vitest';
import { MAX_RAIN_MM_H, Weather } from '../src';
import type { WeatherConfig, WeatherSnapshot } from '../src';
import { rig } from './rig';

const SHOWER = { durationMs: 600_000, peakMmH: 40, riseMs: 120_000, fallMs: 180_000 };

function sky(config?: WeatherConfig, seed = 'sky') {
  let t = 0;
  const random = randomStreams(fnv1a(seed));
  const ctx = { clock: { runMs: () => t, nowMs: () => t }, random };
  const weather = new Weather(ctx, config);
  const run = (ms: number, override?: number) => {
    const rates: number[] = [];
    for (let i = 0; i < ms / 1000; i++) { t += 1000; rates.push(weather.update(override)); }
    return rates;
  };
  const copy = (saved: WeatherSnapshot) => { const other = new Weather(ctx); other.restore(saved); return other; };
  return { weather, run, copy, random };
}

describe('the rain over a station', () => {
  it('is dry by default, and draws no random number for it', () => {
    const s = sky();
    expect(s.run(60_000).every((r) => r === 0)).toBe(true);
    expect(s.weather.gaugeReading()).toEqual({ rateMmH: 0, totalMm: 0 });
    expect(s.random.snapshot()).toEqual({});
  });

  it('brings an authored shower at its time, up to its peak, and takes it away', () => {
    const s = sky({ cells: [{ ...SHOWER, startMs: 100_000 }] });
    expect(Math.max(...s.run(100_000))).toBe(0);
    const rates = s.run(600_000);
    expect(Math.max(...rates)).toBeLessThanOrEqual(40);
    expect(Math.max(...rates)).toBeGreaterThan(40 * 0.85);
    // Half of the rise is half of the rate, less the waves.
    expect(rates[59]).toBeGreaterThan(20 * 0.85 - 0.01);
    expect(rates[59]).toBeLessThanOrEqual(20.01);
    expect(rates.at(-1)).toBe(0);
    expect(s.weather.isRainPending).toBe(false);
  });

  it('gives the same rain for the same seed, and other waves for another seed', () => {
    const cells = [{ ...SHOWER, startMs: 0 }];
    const first = sky({ cells }).run(600_000);
    expect(sky({ cells }).run(600_000)).toEqual(first);
    expect(sky({ cells }, 'other').run(600_000)).not.toEqual(first);
  });

  it('falls off from the rate it has when somebody stops it', () => {
    const s = sky(); s.weather.start(SHOWER);
    const before = s.run(60_000).at(-1)!;
    s.weather.stop();
    const after = s.run(180_000);
    expect(after[0]).toBeGreaterThan(before * 0.9);
    expect(after[0]).toBeLessThan(before * 1.1);
    expect(after.at(-1)).toBe(0);
  });

  it('drops a shower that was stopped before it began', () => {
    const s = sky({ cells: [{ ...SHOWER, startMs: 60_000 }] });
    s.weather.stop();
    expect(Math.max(...s.run(300_000))).toBe(0);
  });

  it('has no rain pending after a shower is stopped at the moment it starts', () => {
    const s = sky(); s.run(1_000);
    s.weather.start(SHOWER); s.weather.stop();
    expect(s.weather.isRainPending).toBe(false);
    expect(Math.max(...s.run(10_000))).toBe(0);
  });

  it('has no rain pending after a shower is stopped before there is rain to see', () => {
    const s = sky(); s.run(1_000);
    s.weather.start(SHOWER); s.run(1_000); s.weather.stop();
    expect(s.weather.isRainPending).toBe(false);
  });

  it('refuses a shower that cannot be', () => {
    const { weather } = sky();
    expect(() => weather.start({ ...SHOWER, riseMs: 500_000 })).toThrow(RangeError);
    expect(() => weather.start({ ...SHOWER, peakMmH: MAX_RAIN_MM_H + 1 })).toThrow(RangeError);
    expect(() => weather.start({ ...SHOWER, peakMmH: NaN })).toThrow(RangeError);
    expect(weather.isRainPending).toBe(false);
  });

  it('goes on with the same rain after a restore from a file', () => {
    const s = sky(); s.weather.start(SHOWER); s.run(200_000);
    const other = s.copy(JSON.parse(JSON.stringify(s.weather.snapshot())) as WeatherSnapshot);
    const next = s.run(1_000);
    expect(other.update()).toBe(next[0]);
    expect(other.gaugeReading()).toEqual(s.weather.gaugeReading());
  });
});

describe('the rain gauge', () => {
  it('needs two tips for a rate, and then reads a steady rain right', () => {
    const s = sky();
    // 36 mm/h is 0.01 mm each second: a tip each 20 s.
    s.run(25_000, 36);
    expect(s.weather.gaugeReading()).toEqual({ rateMmH: 0, totalMm: 0.2 });
    s.run(600_000, 36);
    const { rateMmH, totalMm } = s.weather.gaugeReading();
    expect(rateMmH).toBeCloseTo(36, 0);
    expect(Math.abs(totalMm - 6.25)).toBeLessThan(0.25);
  });

  it('follows the end of the rain late, and reads zero in the end', () => {
    const s = sky(); s.run(600_000, 36); s.run(60_000, 0);
    const late = s.weather.gaugeReading().rateMmH;
    expect(late).toBeGreaterThan(5); expect(late).toBeLessThan(20);
    s.run(900_000, 0);
    expect(s.weather.gaugeReading().rateMmH).toBe(0);
  });
});

describe('a station in the rain', () => {
  it('loses downlink margin, and has it back when the shower is over', () => {
    const r = rig(); const dry = r.run(60_000).downlink!.marginDb;
    r.station.weather.start({ durationMs: 60_000, peakMmH: 150, riseMs: 10_000, fallMs: 10_000 });
    expect(r.run(30_000).downlink!.marginDb).toBeLessThan(dry - 0.02);
    // The LNB still settles a little, so this is not exact.
    expect(Math.abs(r.run(60_000).downlink!.marginDb - dry)).toBeLessThan(0.02);
  });

  it('saves its rain, and loads a file from before there was any', () => {
    const r = rig(); r.station.weather.start(); r.run(60_000);
    const saved = JSON.parse(JSON.stringify(r.save())) as ReturnType<typeof r.save>;
    expect(rig(saved).run(10_000)).toEqual(r.run(10_000));
    delete saved.station.weather;
    const old = rig(saved); old.run(1_000);
    expect(old.station.weather.rainRateMmH).toBe(0);
  });
});
