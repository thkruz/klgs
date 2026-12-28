import { describe, expect, it } from 'vitest';
import { ThermalTrendLog } from '../src/thermal-trend';

/** Drive a log along a first-order approach to `targetC` (tau s), one reading per second of run time */
function run(log: ThermalTrendLog, fromMs: number, seconds: number, startC: number, targetC: number, tauS = 600): number {
  let celsius = startC;
  for (let i = 1; i <= seconds; i++) {
    celsius += (targetC - celsius) * (1 - Math.exp(-1 / tauS));
    log.record(fromMs + i * 1000, celsius);
  }
  return celsius;
}

describe('ThermalTrendLog short-window trend', () => {
  it('keeps the window boundary, ignores duplicate times and clears on restart', () => {
    const log = new ThermalTrendLog(2, 4);
    log.record(0, 10);
    log.record(1999, 98);
    log.record(2000, 12);
    log.record(2000, 99);
    log.record(4000, 14);
    expect(log.samples.map((s) => s.celsius)).toEqual([10, 12, 14]);
    expect(log.readingMinutesAgo(5 / 60)).toBe(10);
    expect(log.readingMinutesAgo(5.1 / 60)).toBeNull();
    log.record(6000, 16);
    expect(log.samples.map((s) => s.celsius)).toEqual([12, 14, 16]);
    log.record(100, 20);
    expect(log.samples).toEqual([{ tMs: 100, celsius: 20 }]);
  });

  it('trends over the last minute, sampled every 5 s', () => {
    const log = new ThermalTrendLog();
    expect(log.trendWindowS).toBe(60);
    expect(log.sampleIntervalS).toBe(5);
  });

  it('a warm-up after a cool-down turns the trend positive within 45 s', () => {
    const log = new ThermalTrendLog();
    // Ten minutes powered off, cooling from 31 toward a 25 degC room
    const cooled = run(log, 0, 600, 31, 25);
    expect(log.trendCPerMin() as number).toBeLessThan(0);
    // Power on: heading for 45 degC
    run(log, 600_000, 45, cooled, 45);
    expect(log.trendCPerMin() as number).toBeGreaterThan(0.5);
    // The rolling 10 min ago sample still shows the cool-down's start
    expect(log.readingMinutesAgo(10) as number).toBeGreaterThan(cooled);
  });

  it('a de-rate turns a climbing trend negative within 45 s', () => {
    const log = new ThermalTrendLog();
    // Heating 58 -> 63.3 toward 65
    const hot = run(log, 0, 600, 58, 65);
    expect(log.trendCPerMin() as number).toBeGreaterThan(0.1);
    // De-rate: target drops to 56 degC
    run(log, 600_000, 45, hot, 56);
    expect(log.trendCPerMin() as number).toBeLessThan(-0.3);
  });

  it('a backfilled hot unit reads its approach slope: 62 heading for 65 with tau 10 min is about +0.3 degC/min', () => {
    const log = new ThermalTrendLog();
    log.backfill(1_000_000, 62, 65, 600, 25);
    const trend = log.trendCPerMin() as number;
    expect(trend).toBeGreaterThan(0.25);
    expect(trend).toBeLessThan(0.4);
    expect(log.readingMinutesAgo(10) as number).toBeCloseTo(65 - 3 * Math.E, 1);
  });

  it('a unit that heats up was never colder than ambient', () => {
    const log = new ThermalTrendLog();
    log.backfill(0, 62, 65, 600, 25);
    // 65 - 3 e^(20/10) = 42.8 after 20 minutes; the curve alone would give 4.7 after 30
    expect(log.readingMinutesAgo(20)).toBeCloseTo(42.8, 1);
    expect(log.readingMinutesAgo(30)).toBe(25);
    expect(Math.min(...log.samples.map((s) => s.celsius))).toBe(25);
    // Already below ambient: it stays there
    log.backfill(0, 20, 65, 600, 25);
    expect(log.readingMinutesAgo(30)).toBe(20);
  });

  it('a unit that cools down has a flat past', () => {
    const log = new ThermalTrendLog();
    log.backfill(0, 90, 65, 600, 25);
    expect(new Set(log.samples.map((s) => s.celsius))).toEqual(new Set([90]));
    expect(log.samples).toHaveLength(361);
  });
});
