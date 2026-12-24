/**
 * Mains power inside a rack: which units have power through UPS, automatic transfer switch (ATS) and power strip, and how
 * long a UPS battery lasts. The supply of the site itself is the host's.
 */
import type { Clock } from './context';

/** A UPS battery. The run time at another load is `runMsAtRated * (load / ratedW) ** -runExponent`. */
export interface UpsBattery {
  ratedW: number;
  /** How long a full battery carries the rated load, ms. */
  runMsAtRated: number;
  /** Above 1, a light load runs for longer than in proportion. Default 1. */
  runExponent?: number;
  /** From empty to full, ms. */
  rechargeMs: number;
}

/**
 * APC SMT2200RM2U. Run times of 6.6 minutes at 1920 W and 17.7 minutes at 1000 W, and 3 hours to recharge, as a dealer
 * lists them: https://www.bhphotovideo.com/c/product/1384840-REG/apc_smt2200rm2uc_smart_ups_2200va_lcd_rm.html
 * Other dealers state 5 to 6.6 minutes at full load. The exponent joins the two points.
 */
export const APC_SMT2200RM2U_BATTERY: Readonly<UpsBattery> = Object.freeze({ ratedW: 1920, runMsAtRated: 396_000, runExponent: 1.51, rechargeMs: 10_800_000 });

/**
 * How long the preferred input of an ATS must be back before the switch returns to it, ms. Stated for the APC AP44xx:
 * https://www.se.com/ca/en/faqs/FA327612. The transfer itself takes 12 ms at most, less than one step, so no unit notices.
 */
export const ATS_RETURN_DELAY_MS = 30_000;

/**
 * Where an input is plugged in: the name of a supply of the site, or `<unit>/<outlet>`. Null: not plugged in. Supplies,
 * inputs and outlets have their names in one list, so a unit name must not contain a slash.
 */
export type PowerPoint = string;

interface PowerUnitBase {
  id: string;
  /** By input name. */
  inputs: Readonly<Record<string, PowerPoint | null>>;
}

export type PowerUnit = PowerUnitBase & (
  /** Takes power. It runs while one of its inputs is live, and draws in equal parts from the live ones. */
  | { kind: 'load'; watts: number }
  /** A power strip (PDU) with one input. */
  | { kind: 'strip'; outlets: readonly string[] }
  /** Two inputs. It feeds its outlets from the preferred one while that is live. */
  | { kind: 'ats'; outlets: readonly string[]; preferred: string; returnDelayMs?: number }
  /** One input. The battery takes over at once when it is dead. */
  | { kind: 'ups'; outlets: readonly string[]; battery: Readonly<UpsBattery> }
);

export interface PowerFeedConfig {
  /** Names of the supplies of the site, for example `mains` or `generator`. */
  supplies: readonly string[];
  units: readonly PowerUnit[];
}

export interface PowerFeedInput {
  /** False for what is dead: a supply (`mains`), an outlet (`strip1/Outlet 3`) or an input cord (`ups1/Input cord`). Default all live. */
  live?: Readonly<Record<PowerPoint, boolean>>;
  /** Draw of a load that is not at its configured one, W. For example 0 for a unit that is switched off. */
  watts?: Readonly<Record<string, number>>;
}

export type PowerFeedEvent = {
  unit: string;
  event: 'power-lost' | 'power-returned' | 'on-battery' | 'off-battery' | 'battery-empty' | 'transferred';
};

export interface UpsReading {
  /** 0 to 1. */
  charge: number;
  isOnBattery: boolean;
  loadW: number;
  /** Time the battery carries the present load, ms. Infinite without a load. */
  remainingMs: number;
}

export interface PowerFeedSnapshot {
  lastRunMs: number | null;
  input: PowerFeedInput;
  charge: Record<string, number>;
  /** By ATS: the input in use, and since when the preferred one is back. */
  transfer: Record<string, { active: string; returnedMs: number | null }>;
  powered: Record<string, boolean>;
  onBattery: Record<string, boolean>;
}

const at = (unit: string, port: string): PowerPoint => `${unit}/${port}`;

export class PowerFeed {
  /** Feeding units before the units they feed. */
  private readonly order: readonly PowerUnit[];
  private readonly live = new Set<PowerPoint>();
  private readonly loads = new Map<PowerPoint, number>();
  private saved: PowerFeedSnapshot = { lastRunMs: null, input: {}, charge: {}, transfer: {}, powered: {}, onBattery: {} };

  constructor(private readonly clock: Clock, private readonly config: PowerFeedConfig, saved?: PowerFeedSnapshot) {
    this.order = inFeedOrder(config);
    for (const u of config.units) {
      if (u.kind === 'ups') this.saved.charge[u.id] = 1;
      if (u.kind === 'ats') this.saved.transfer[u.id] = { active: u.preferred, returnedMs: null };
    }
    if (saved) this.restore(saved);
    else this.settle();
  }

  /** Brings the batteries and switches up to now. Call it once per step. Returns what changed. */
  update(input: PowerFeedInput = {}): PowerFeedEvent[] {
    this.checkNames(input);
    const { saved } = this;
    const now = this.clock.runMs();
    // The time up to now ran on the loads and supplies as they were. A run time that started again counts as no time.
    const elapsedMs = Math.max(0, now - (saved.lastRunMs ?? now));
    const events: PowerFeedEvent[] = [];
    for (const u of this.config.units) if (u.kind === 'ups') this.useBattery(u.id, u.battery, elapsedMs, events);
    saved.lastRunMs = now;
    saved.input = structuredClone(input);

    const before = { powered: { ...saved.powered }, onBattery: { ...saved.onBattery }, transfer: structuredClone(saved.transfer) };
    this.settle();
    for (const { id, kind } of this.order) {
      if (kind === 'ats' && saved.transfer[id].active !== before.transfer[id].active) events.push({ unit: id, event: 'transferred' });
      if (kind === 'ups' && saved.onBattery[id] !== before.onBattery[id] && (saved.onBattery[id] || saved.powered[id])) {
        events.push({ unit: id, event: saved.onBattery[id] ? 'on-battery' : 'off-battery' });
      }
      if (saved.powered[id] !== before.powered[id]) events.push({ unit: id, event: saved.powered[id] ? 'power-returned' : 'power-lost' });
    }
    return events;
  }

  /** The unit has power now: a load runs, or a strip, ATS or UPS has power for its outlets. */
  isPowered(unit: string): boolean {
    this.unit(unit);
    return this.saved.powered[unit];
  }

  /** There is voltage at a supply, an outlet or an input now. */
  isLive(point: PowerPoint): boolean {
    if (!this.points().has(point)) throw new RangeError(`no supply, input or outlet is called ${point}`);
    return this.live.has(point);
  }

  /** The input an ATS uses. */
  activeInput(ats: string): string {
    if (this.unit(ats).kind !== 'ats') throw new RangeError(`${ats} is not a transfer switch`);
    return this.saved.transfer[ats].active;
  }

  ups(id: string): UpsReading {
    const u = this.unit(id);
    if (u.kind !== 'ups') throw new RangeError(`${id} is not a UPS`);
    const charge = this.saved.charge[id];
    const loadW = this.loadOf(u);
    return { charge, isOnBattery: this.saved.onBattery[id], loadW, remainingMs: loadW > 0 ? charge * runMs(u.battery, loadW) : Number.POSITIVE_INFINITY };
  }

  /** Sets the charge of a UPS battery, 0 to 1. The next step acts on it. */
  setCharge(ups: string, charge: number): void {
    if (this.unit(ups).kind !== 'ups' || !(charge >= 0 && charge <= 1)) throw new RangeError('a charge from 0 to 1 needs a UPS');
    this.saved.charge[ups] = charge;
  }

  snapshot(): PowerFeedSnapshot {
    return structuredClone(this.saved);
  }

  /** The snapshot must be from the same configuration. */
  restore(saved: PowerFeedSnapshot): void {
    this.saved = structuredClone(saved);
    this.settle();
  }

  private unit(id: string): PowerUnit {
    const unit = this.config.units.find((u) => u.id === id);
    if (!unit) throw new RangeError(`no unit is called ${id}`);
    return unit;
  }

  private points(): Set<PowerPoint> {
    const ports = this.config.units.flatMap((u) => [...Object.keys(u.inputs), ...('outlets' in u ? u.outlets : [])].map((p) => at(u.id, p)));
    return new Set([...this.config.supplies, ...ports]);
  }

  /** A fault on a name that does not exist would do nothing without a word. */
  private checkNames({ live = {}, watts = {} }: PowerFeedInput): void {
    const known = this.points();
    for (const point of Object.keys(live)) if (!known.has(point)) throw new RangeError(`no supply, input or outlet is called ${point}`);
    for (const [id, w] of Object.entries(watts)) {
      if (this.unit(id).kind !== 'load' || !(w >= 0 && Number.isFinite(w))) throw new RangeError(`${id} needs a load and a draw of 0 or more`);
    }
  }

  private useBattery(id: string, battery: UpsBattery, ms: number, events: PowerFeedEvent[]): void {
    const { charge, onBattery, powered } = this.saved;
    const isCharging = powered[id] && !onBattery[id];
    const change = isCharging ? ms / battery.rechargeMs : onBattery[id] ? -ms / runMs(battery, this.loadOf(this.unit(id))) : 0;
    const next = Math.min(1, Math.max(0, charge[id] + change));
    if (onBattery[id] && next === 0 && charge[id] > 0) events.push({ unit: id, event: 'battery-empty' });
    charge[id] = next;
  }

  /** Works out what is live from the supplies to the loads, then the draw from the loads back. */
  private settle(): void {
    const { input, charge, powered, onBattery } = this.saved;
    const isOff = (point: PowerPoint) => input.live?.[point] === false;
    const { live } = this;
    live.clear();
    for (const s of this.config.supplies) if (!isOff(s)) live.add(s);
    for (const u of this.order) {
      const liveInputs = Object.entries(u.inputs).filter(([port, from]) => from !== null && live.has(from) && !isOff(at(u.id, port))).map(([port]) => port);
      for (const port of liveInputs) live.add(at(u.id, port));
      powered[u.id] = liveInputs.length > 0;
      if (u.kind === 'ats') powered[u.id] = this.switchOver(u, liveInputs);
      if (u.kind === 'ups') {
        onBattery[u.id] = liveInputs.length === 0 && charge[u.id] > 0;
        powered[u.id] ||= onBattery[u.id];
      }
      if (u.kind !== 'load' && powered[u.id]) for (const o of u.outlets) if (!isOff(at(u.id, o))) live.add(at(u.id, o));
    }
    this.settleLoads();
  }

  /** Picks the input of an ATS. Returns whether its outlets have power. */
  private switchOver(u: Extract<PowerUnit, { kind: 'ats' }>, liveInputs: readonly string[]): boolean {
    const t = this.saved.transfer[u.id];
    const now = this.saved.lastRunMs ?? 0;
    if (!liveInputs.includes(u.preferred) || t.active === u.preferred) t.returnedMs = null;
    else if (t.returnedMs === null || t.returnedMs > now) t.returnedMs = now;
    const isBack = t.returnedMs !== null && now - t.returnedMs >= (u.returnDelayMs ?? ATS_RETURN_DELAY_MS);
    if (isBack || (!liveInputs.includes(t.active) && liveInputs.length > 0)) {
      t.active = isBack || liveInputs.includes(u.preferred) ? u.preferred : liveInputs[0];
      t.returnedMs = null;
    }
    return liveInputs.includes(t.active);
  }

  private settleLoads(): void {
    this.loads.clear();
    for (const u of [...this.order].reverse()) {
      const used = Object.entries(u.inputs).filter(([port]) => this.live.has(at(u.id, port)) && (u.kind !== 'ats' || this.saved.transfer[u.id].active === port));
      // The power that recharges a battery is not counted.
      const watts = u.kind === 'load' ? (this.saved.input.watts?.[u.id] ?? u.watts) : this.loadOf(u);
      for (const [, from] of used) if (from !== null) this.loads.set(from, (this.loads.get(from) ?? 0) + watts / used.length);
    }
  }

  private loadOf(u: PowerUnit): number {
    return 'outlets' in u ? u.outlets.reduce((sum, o) => sum + (this.loads.get(at(u.id, o)) ?? 0), 0) : 0;
  }
}

/** How long a full battery carries a load, ms. */
function runMs({ ratedW, runMsAtRated, runExponent = 1 }: UpsBattery, loadW: number): number {
  return runMsAtRated * (loadW / ratedW) ** -runExponent;
}

function inFeedOrder({ supplies, units }: PowerFeedConfig): PowerUnit[] {
  const names = [...supplies, ...units.map((u) => u.id)];
  if (new Set(names).size !== names.length || names.some((n) => n === '' || n.includes('/'))) throw new RangeError('supplies and units need different names without a slash');
  for (const u of units) checkUnit(u);
  const outlets = new Set([...supplies, ...units.flatMap((u) => ('outlets' in u ? u.outlets.map((o) => at(u.id, o)) : []))]);
  const order: PowerUnit[] = [];
  const reached = new Set<PowerPoint>(supplies);
  let waiting = [...units];
  while (waiting.length) {
    const ready = waiting.filter((u) => Object.values(u.inputs).every((from) => from === null || reached.has(from)));
    if (!ready.length) {
      const missing = waiting.flatMap((u) => Object.values(u.inputs)).find((from) => from !== null && !outlets.has(from));
      throw new RangeError(missing ? `no supply or outlet is called ${missing}` : 'units feed each other in a ring');
    }
    for (const u of ready) if ('outlets' in u) for (const o of u.outlets) reached.add(at(u.id, o));
    order.push(...ready);
    waiting = waiting.filter((u) => !ready.includes(u));
  }
  return order;
}

function checkUnit(u: PowerUnit): void {
  const inputs = Object.keys(u.inputs);
  const ports = [...inputs, ...('outlets' in u ? u.outlets : [])];
  if (new Set(ports).size !== ports.length) throw new RangeError(`${u.id} has two ports of one name`);
  if (u.kind === 'load' && !(u.watts >= 0 && Number.isFinite(u.watts))) throw new RangeError(`${u.id} needs a draw of 0 or more`);
  if ((u.kind === 'strip' || u.kind === 'ups') && inputs.length !== 1) throw new RangeError(`${u.id} needs one input`);
  if (u.kind === 'ats' && (inputs.length !== 2 || !inputs.includes(u.preferred) || !((u.returnDelayMs ?? 0) >= 0))) {
    throw new RangeError(`${u.id} needs two inputs, one of them preferred, and a return delay of 0 or more`);
  }
  if (u.kind === 'ups') {
    const { ratedW, runMsAtRated, runExponent = 1, rechargeMs } = u.battery;
    if (![ratedW, runMsAtRated, runExponent, rechargeMs].every((v) => v > 0 && Number.isFinite(v))) throw new RangeError(`${u.id} needs battery values above 0`);
  }
}
