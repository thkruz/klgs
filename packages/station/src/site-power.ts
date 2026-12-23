import type { EquipmentContext } from '@klgs/equipment';

export interface SitePowerConfig {
  /** From the loss of the mains until the generator carries the site, ms. */
  generatorStartMs: number;
  /** How long a full battery carries the site, ms. */
  batteryRunMs: number;
  /** How long an empty battery takes to fill, ms. */
  batteryChargeMs: number;
}

/** Values of a small site with a rack-sized UPS and a diesel generator. Assumed. */
export const DEFAULT_SITE_POWER: Readonly<SitePowerConfig> = Object.freeze({ generatorStartMs: 15_000, batteryRunMs: 600_000, batteryChargeMs: 14_400_000 });

export type PowerSource = 'mains' | 'generator' | 'battery' | 'none';
export type SupplyFault = 'mains' | 'generator';

export interface SitePowerSnapshot {
  faults: Record<SupplyFault, boolean>;
  isGeneratorRunning: boolean;
  /** Running time at which a starting generator takes the load. Null: it does not start. */
  generatorDueMs: number | null;
  /** 0 to 1. */
  charge: number;
  lastRunMs: number | null;
}

/**
 * The supply of the site: mains, a generator that starts when the mains is out, and a UPS whose battery carries the
 * equipment until then. Everything on the site is one load behind the UPS. The generator stops as soon as the mains is back.
 */
export class SitePower {
  private faults: Record<SupplyFault, boolean> = { mains: false, generator: false };
  private isGeneratorRunning = false;
  private generatorDueMs: number | null = null;
  private charge = 1;
  private lastRunMs: number | null = null;

  constructor(private readonly ctx: EquipmentContext, private readonly config: Readonly<SitePowerConfig> = DEFAULT_SITE_POWER) {
    if (!Object.values(config).every((ms) => ms > 0)) throw new RangeError('site power needs times above 0');
  }

  get source(): PowerSource {
    if (!this.faults.mains) return 'mains';
    if (this.isGeneratorRunning) return 'generator';
    return this.charge > 0 ? 'battery' : 'none';
  }

  get isPlantPowered(): boolean {
    return this.source !== 'none';
  }

  get generator(): 'stopped' | 'starting' | 'running' {
    if (this.isGeneratorRunning) return 'running';
    return this.generatorDueMs === null ? 'stopped' : 'starting';
  }

  get batteryCharge(): number {
    return this.charge;
  }

  hasFault(supply: SupplyFault): boolean {
    return this.faults[supply];
  }

  /** Breaks or repairs one supply now. */
  setFault(supply: SupplyFault, isFaulted: boolean): void {
    // The time up to now ran on the supplies as they were.
    this.update();
    this.faults[supply] = isFaulted;
    this.control();
  }

  /** Brings the supplies up to now, and returns whether the equipment has power. */
  update(): boolean {
    const now = this.ctx.clock.runMs();
    let at = this.lastRunMs ?? now;
    // The generator can take the load in the middle of a step.
    if (this.generatorDueMs !== null && this.generatorDueMs <= now) {
      const due = Math.max(at, this.generatorDueMs);
      this.use(due - at);
      at = due;
      this.isGeneratorRunning = true;
      this.generatorDueMs = null;
    }
    this.use(now - at);
    this.lastRunMs = now;
    return this.isPlantPowered;
  }

  private control(): void {
    const isNeeded = this.faults.mains && !this.faults.generator;
    if (!isNeeded) {
      this.isGeneratorRunning = false;
      this.generatorDueMs = null;
    } else if (!this.isGeneratorRunning) {
      this.generatorDueMs ??= this.ctx.clock.runMs() + this.config.generatorStartMs;
    }
  }

  private use(ms: number): void {
    if (!(ms > 0)) return;
    const isCharging = !this.faults.mains || this.isGeneratorRunning;
    const change = isCharging ? ms / this.config.batteryChargeMs : -ms / this.config.batteryRunMs;
    this.charge = Math.min(1, Math.max(0, this.charge + change));
  }

  snapshot(): SitePowerSnapshot {
    const { faults, isGeneratorRunning, generatorDueMs, charge, lastRunMs } = this;
    return structuredClone({ faults, isGeneratorRunning, generatorDueMs, charge, lastRunMs });
  }

  restore(saved: SitePowerSnapshot): void {
    const { faults, isGeneratorRunning, generatorDueMs, charge, lastRunMs } = structuredClone(saved);
    Object.assign(this, { faults, isGeneratorRunning, generatorDueMs, charge, lastRunMs });
  }
}
