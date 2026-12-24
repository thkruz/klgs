import type { EquipmentContext } from '@klgs/equipment';

export interface SitePowerConfig {
  /** From the loss of the mains until the generator carries the site, ms. */
  generatorStartMs: number;
  /** How long a full battery carries the site, ms. */
  batteryRunMs: number;
  /** How long an empty battery takes to fill, ms. */
  batteryChargeMs: number;
  /** The loads behind the UPS, each shed and restored by itself. Default: one combined load that is always on. */
  loads?: readonly SiteLoad[];
  /** What stays on whatever is shed, in the unit of the loads' draws. It drains the battery too. Default 0. */
  baseDraw?: number;
}

/** The devices of a station that a load can feed. */
export type SiteDevice = 'buc' | 'hpa' | 'lnb' | 'pedestal';

export interface SiteLoad {
  name: string;
  /** What it takes, in any one unit: only its part of the sum of all draws counts. `batteryRunMs` is with all on. */
  draw: number;
  /** The devices that lose their power while it is shed. Default: none. */
  feeds?: readonly SiteDevice[];
}

/**
 * Values of a small site with a rack-sized UPS and a diesel generator.
 *
 * - Generator, 15 s: assumed, a start and transfer for a site without a life safety duty. Emergency power under NFPA 110
 *   Type 10 must be there in 10 s: https://www.cummins.com/sites/default/files/2019-03/PowerHour_NFPA110.pdf
 * - Battery, 10 minutes: UPS batteries have traditionally been sized for 15 minutes, and shorter times are in use:
 *   https://www.vertiv.com/48e0ba/globalassets/documents/battcon-static-assets/2011/important-considerations-when-reducing-the-run-times-of-vrla-ups-batteries.pdf
 *   The 10 minutes within that are assumed.
 * - Charge, 4 hours from empty: assumed, near the 3 h typical recharge time of a rack UPS:
 *   https://cdn.blueally.com/apcguard/datasheets/SMT2200RM2UC_datasheet.pdf
 *
 * That the battery fills and drains in a straight line, also with loads shed, is an assumption for simplicity.
 */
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
  /** The names of the loads that are shed. Only with `loads` in the configuration. */
  shed?: string[];
}

/**
 * The supply of the site: mains, a generator that starts when the mains is out, and a UPS whose battery carries the
 * equipment until then. The generator stops as soon as the mains is back. Without `loads` in the configuration everything
 * on the site is one load behind the UPS. With them, the battery drains in proportion to the draw of the loads still on.
 * A load that names devices in `feeds` also takes their power while it is shed.
 */
export class SitePower {
  private faults: Record<SupplyFault, boolean> = { mains: false, generator: false };
  private isGeneratorRunning = false;
  private generatorDueMs: number | null = null;
  private charge = 1;
  private lastRunMs: number | null = null;
  private readonly shed = new Set<string>();

  constructor(private readonly ctx: EquipmentContext, private readonly config: Readonly<SitePowerConfig> = DEFAULT_SITE_POWER) {
    const { loads, baseDraw = 0, ...times } = config;
    if (!(baseDraw >= 0 && Number.isFinite(baseDraw))) throw new RangeError('site power needs a base draw of 0 or more');
    if (!Object.values(times).every((ms) => ms > 0)) throw new RangeError('site power needs times above 0');
    const isNamed = loads?.every(({ name, draw }) => name !== '' && draw > 0 && Number.isFinite(draw)) ?? true;
    if (!isNamed || new Set(loads?.map((l) => l.name)).size !== (loads?.length ?? 0)) {
      throw new RangeError('site loads need different names and a draw above 0');
    }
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

  /** The named loads and whether each is on. Empty without `loads` in the configuration. */
  get loads(): { name: string; on: boolean }[] {
    return (this.config.loads ?? []).map(({ name }) => ({ name, on: !this.shed.has(name) }));
  }

  /** Sheds or restores one load now. False: the site has no load of that name. */
  setLoad(name: string, isOn: boolean): boolean {
    if (!this.config.loads?.some((l) => l.name === name)) return false;
    // The time up to now ran on the loads as they were.
    this.update();
    if (isOn) this.shed.delete(name);
    else this.shed.add(name);
    return true;
  }

  /** The shed load that takes the power from a device, or null while the device is fed. */
  shedLoadOf(device: SiteDevice): string | null {
    return this.config.loads?.find((l) => this.shed.has(l.name) && l.feeds?.includes(device))?.name ?? null;
  }

  /** The part of the full draw that is still on, 0 to 1. */
  private get drawOn(): number {
    const { loads, baseDraw = 0 } = this.config;
    if (!loads?.length) return 1;
    const sum = (list: readonly SiteLoad[]) => list.reduce((total, l) => total + l.draw, 0);
    return (baseDraw + sum(loads.filter((l) => !this.shed.has(l.name)))) / (baseDraw + sum(loads));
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
    const change = isCharging ? ms / this.config.batteryChargeMs : (-ms * this.drawOn) / this.config.batteryRunMs;
    this.charge = Math.min(1, Math.max(0, this.charge + change));
  }

  snapshot(): SitePowerSnapshot {
    const { faults, isGeneratorRunning, generatorDueMs, charge, lastRunMs } = this;
    return structuredClone({ faults, isGeneratorRunning, generatorDueMs, charge, lastRunMs, ...(this.config.loads ? { shed: [...this.shed] } : {}) });
  }

  restore(saved: SitePowerSnapshot): void {
    const { faults, isGeneratorRunning, generatorDueMs, charge, lastRunMs } = structuredClone(saved);
    Object.assign(this, { faults, isGeneratorRunning, generatorDueMs, charge, lastRunMs });
    this.shed.clear();
    for (const name of saved.shed ?? []) this.shed.add(name);
  }
}
