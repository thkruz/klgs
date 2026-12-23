import type { EquipmentContext } from '@klgs/equipment';

/** One shower over the station, as somebody writes it down. Times are in ms, the start in running time of the station. */
export interface RainCell {
  startMs: number;
  /** From the first drop to the last, with the rise and the fall. */
  durationMs: number;
  peakMmH: number;
  riseMs: number;
  fallMs: number;
}

export interface WeatherConfig {
  /** Rain that comes by itself. None: dry until somebody starts a shower. */
  cells?: readonly RainCell[];
}

/** A shower as it runs. The two phases are drawn once, so a restored shower goes on with the same rain. */
interface RunningCell {
  startMs: number;
  riseMs: number;
  fallStartMs: number;
  fallMs: number;
  peakMmH: number;
  phases: [number, number];
}

interface GaugeMemory {
  /** Rain in the bucket since the last tip, mm. */
  bucketMm: number;
  tips: number;
  lastTipMs: number | null;
  /** Time between the last two tips. Null before the second one of a shower. */
  intervalMs: number | null;
}

export interface WeatherSnapshot {
  cells: RunningCell[];
  gauge: GaugeMemory;
  rateMmH: number;
  lastRunMs: number | null;
}

/** What the rain gauge of the station reports. */
export interface RainGaugeReading {
  rateMmH: number;
  totalMm: number;
}

/** The shower an instructor starts without values: heavy enough to see at S-band's low rain loss, gone in 20 minutes. */
export const DEFAULT_SHOWER: Readonly<Omit<RainCell, 'startMs'>> = Object.freeze({ durationMs: 1_200_000, peakMmH: 50, riseMs: 180_000, fallMs: 300_000 });

/** Heaviest rate accepted, mm/h. More is not rain that a station sees. */
export const MAX_RAIN_MM_H = 200;
/** Rain in a real shower comes in waves. Their depth and periods are assumed. */
const WAVE_DEPTH = 0.15;
const WAVE_PERIODS_MS = [97_000, 41_000] as const;
/** One tip of a common tipping bucket gauge, mm. */
const TIP_MM = 0.2;
/** Without a tip for this long the gauge reports no rain, ms. */
const GAUGE_DRY_MS = 900_000;
const MS_PER_HOUR = 3_600_000;

const smooth = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : (1 - Math.cos(Math.PI * x)) / 2);
const ramp = (elapsedMs: number, lengthMs: number) => (lengthMs > 0 ? smooth(elapsedMs / lengthMs) : elapsedMs >= 0 ? 1 : 0);

function rateOf(cell: RunningCell, atMs: number): number {
  // A shower that is stopped while it grows falls from the rate it had.
  const grown = atMs < cell.startMs ? 0 : ramp(Math.min(atMs, cell.fallStartMs) - cell.startMs, cell.riseMs);
  const left = atMs < cell.fallStartMs ? 1 : 1 - ramp(atMs - cell.fallStartMs, cell.fallMs);
  const wave = WAVE_PERIODS_MS.reduce((sum, period, i) => sum + (1 + Math.sin(2 * Math.PI * (atMs / period + cell.phases[i]))) / 4, 0);
  return cell.peakMmH * grown * left * (1 - WAVE_DEPTH * wave);
}

/** The rain over one station, and the gauge that measures it. Authored values and seeded draws only: no real weather. */
export class Weather {
  private cells: RunningCell[] = [];
  private gauge: GaugeMemory = { bucketMm: 0, tips: 0, lastTipMs: null, intervalMs: null };
  private rateMmH = 0;
  private lastRunMs: number | null = null;

  constructor(private readonly ctx: EquipmentContext, config: WeatherConfig = {}) {
    for (const cell of config.cells ?? []) this.add(cell);
  }

  /** The true rate as of the last step, mm/h. */
  get rainRateMmH(): number {
    return this.rateMmH;
  }

  /** A shower is over the station or on its way. */
  get isRainPending(): boolean {
    return this.cells.length > 0;
  }

  add({ startMs, durationMs, peakMmH, riseMs, fallMs }: RainCell): void {
    const isTimed = [startMs, durationMs, riseMs, fallMs].every(Number.isFinite) && riseMs >= 0 && fallMs >= 0 && durationMs > 0 && riseMs + fallMs <= durationMs;
    if (!isTimed) throw new RangeError('a rain cell needs a duration above 0 that holds its rise and its fall');
    if (!(peakMmH > 0 && peakMmH <= MAX_RAIN_MM_H)) throw new RangeError(`a rain cell needs a peak above 0 and up to ${MAX_RAIN_MM_H} mm/h`);
    const random = this.ctx.random('weather');
    this.cells.push({ startMs, riseMs, fallStartMs: startMs + durationMs - fallMs, fallMs, peakMmH, phases: [random.next(), random.next()] });
  }

  /** Starts a shower now. */
  start(shower: Partial<Omit<RainCell, 'startMs'>> = {}): void {
    this.add({ ...DEFAULT_SHOWER, ...shower, startMs: this.ctx.clock.runMs() });
  }

  /** The rain over the station begins to fall off now, over its own fall time. A shower that has not begun does not come. */
  stop(): void {
    const now = this.ctx.clock.runMs();
    this.cells = this.cells.filter((c) => c.startMs <= now);
    for (const cell of this.cells) cell.fallStartMs = Math.min(cell.fallStartMs, now);
  }

  /** Brings the rain up to now. `overrideMmH` replaces the showers for this step; the gauge measures it like any rain. */
  update(overrideMmH?: number): number {
    const now = this.ctx.clock.runMs();
    this.cells = this.cells.filter((c) => now < c.fallStartMs + c.fallMs);
    const rate = overrideMmH ?? Math.min(MAX_RAIN_MM_H, this.cells.reduce((sum, c) => sum + rateOf(c, now), 0));
    this.collect((rate + this.rateMmH) / 2, now);
    this.rateMmH = rate;
    this.lastRunMs = now;
    return rate;
  }

  private collect(rateMmH: number, now: number): void {
    const from = this.lastRunMs ?? now;
    if (!(now > from) || !(rateMmH > 0)) return;
    const { gauge } = this;
    let left = (rateMmH * (now - from)) / MS_PER_HOUR;
    while (gauge.bucketMm + left >= TIP_MM) {
      left -= TIP_MM - gauge.bucketMm;
      gauge.bucketMm = 0;
      gauge.tips++;
      const at = now - (left / rateMmH) * MS_PER_HOUR;
      const since = gauge.lastTipMs === null ? Infinity : at - gauge.lastTipMs;
      gauge.intervalMs = since < GAUGE_DRY_MS ? since : null;
      gauge.lastTipMs = at;
    }
    gauge.bucketMm += left;
  }

  /** The gauge knows the rate only from its tips: it needs two, and it follows the end of a shower late. */
  gaugeReading(): RainGaugeReading {
    const { tips, lastTipMs, intervalMs } = this.gauge;
    const quietMs = lastTipMs === null ? Infinity : (this.lastRunMs ?? lastTipMs) - lastTipMs;
    const rateMmH = intervalMs === null || quietMs >= GAUGE_DRY_MS ? 0 : (TIP_MM * MS_PER_HOUR) / Math.max(intervalMs, quietMs);
    return { rateMmH, totalMm: tips * TIP_MM };
  }

  snapshot(): WeatherSnapshot {
    return structuredClone({ cells: this.cells, gauge: this.gauge, rateMmH: this.rateMmH, lastRunMs: this.lastRunMs });
  }

  restore(saved: WeatherSnapshot): void {
    const { cells, gauge, rateMmH, lastRunMs } = structuredClone(saved);
    Object.assign(this, { cells, gauge, rateMmH, lastRunMs });
  }
}
