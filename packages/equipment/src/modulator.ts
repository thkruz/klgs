/**
 * One transmit modem: its start-up, carrier key, loopback, output budget and faults. It makes the IF carrier that the
 * up-converter gets.
 */

import type { Clock } from './context';
import { dbToLinearPower, linearPowerToDb } from './db';
import { replaceState } from './restore';
import type { IfCarrier } from './units';

/** Start of the modem's software after power-on, ms. */
export const MODEM_BOOT_MS = 4000;
const POWER_DOWN_MS = 250;
/** Time the fault reset takes, ms. */
const FAULT_RESET_MS = 250;
/**
 * Default frequency error of a transmit modem on its own oscillator, parts per million: the stated frequency stability
 * of the Radyne DM240XR.
 */
export const MODULATOR_INTERNAL_REFERENCE_PPM = 1;
/** Load at which the output budget is used up: carrier power in dBm plus the bandwidth in dB-MHz. */
const BUDGET_DBM = 10;
const BUDGET_WARNING_PERCENT = 90;
/** An intermittent fault passes the carrier for about 4 s, then drops it for 1 s. */
const FAULT_ON_MS = 4000;
const FAULT_OFF_MS = 1000;
const FAULT_VARIATION_MS = 500;
const FAULT_VARIATION_PERIOD_MS = 10_000;

export interface ModulatorState {
  isPowered: boolean;
  /** The software starts. The modem has no power for its carrier yet. */
  isBooting: boolean;
  /** The carrier is keyed. */
  isTransmitting: boolean;
  /** The carrier goes back to the receive IF instead of the up-converter. */
  isLoopback: boolean;
  /** Tripped. No carrier until a reset with the key off. */
  isFaulted: boolean;
  /** Bad hardware that drops the carrier now and then. */
  hasIntermittentFault: boolean;
  carrier: IfCarrier;
}

/** Times are run times in ms. Null: nothing pending. */
export interface ModulatorMemory {
  bootStartedMs: number | null;
  powerDownStartedMs: number | null;
  resetStartedMs: number | null;
  faultCycleStartedMs: number | null;
  /** There while the modem has no supply, and then until its software has started again. */
  supply?: 'lost' | 'restarting';
  /** There while the modem runs on its own oscillator. */
  isOnInternalReference?: true;
}

export interface ModulatorInput {
  /** False: this modem has no supply. When it returns, the software starts again and a keyed carrier follows. Default true. */
  hasSupply?: boolean;
  /** False: the external 10 MHz is missing and the modem runs on its own oscillator. Default true. */
  hasReference?: boolean;
}

/** What `update` finished. */
export type ModulatorEvent = 'boot-complete' | 'power-off' | 'fault-reset';

export type ModulatorCondition =
  | { code: 'modulator.faulted' | 'modulator.intermittent-fault' | 'modulator.loopback' | 'modulator.internal-reference' }
  | { code: 'modulator.over-budget' | 'modulator.near-budget'; percent: number };

const initialMemory = (): ModulatorMemory => ({ bootStartedMs: null, powerDownStartedMs: null, resetStartedMs: null, faultCycleStartedMs: null });

export class Modulator {
  private memory = initialMemory();

  constructor(
    private readonly clock: Clock,
    /** `unit` tells the modems of one case apart: their intermittent faults do not drop out together. */
    private readonly config: {
      unit: number;
      /** Signed frequency error without the external reference, parts per million. Default MODULATOR_INTERNAL_REFERENCE_PPM. */
      internalReferencePpm?: number;
    },
    /** A host with its own state format passes an object of accessors. */
    readonly state: ModulatorState,
    memory?: ModulatorMemory
  ) {
    if (memory) this.memory = { ...memory };
  }

  /** Finishes what is due. Returns it in order. */
  update({ hasSupply = true, hasReference = true }: ModulatorInput = {}): ModulatorEvent[] {
    const { state, memory } = this;
    if (hasReference) delete memory.isOnInternalReference;
    else memory.isOnInternalReference = true;
    this.followSupply(hasSupply);
    const events: ModulatorEvent[] = [];
    // A restored state can start up without a start time, or have a start time for a boot that is over.
    if (!state.isBooting) memory.bootStartedMs = null;
    else memory.bootStartedMs ??= this.clock.runMs();

    if (this.isDue(memory.bootStartedMs, MODEM_BOOT_MS)) {
      memory.bootStartedMs = null;
      state.isBooting = false;
      state.isPowered = true;
      if (memory.supply) {
        delete memory.supply;
        this.checkBudget();
      }
      events.push('boot-complete');
    }
    if (this.isDue(memory.powerDownStartedMs, POWER_DOWN_MS)) {
      memory.powerDownStartedMs = null;
      state.isPowered = false;
      events.push('power-off');
    }
    if (this.isDue(memory.resetStartedMs, FAULT_RESET_MS)) {
      memory.resetStartedMs = null;
      // A keyed modem would trip again at once.
      if (!state.isTransmitting) state.isFaulted = false;
      events.push('fault-reset');
    }

    if (!state.hasIntermittentFault) memory.faultCycleStartedMs = null;
    else if (memory.faultCycleStartedMs === null || memory.faultCycleStartedMs > this.clock.runMs()) memory.faultCycleStartedMs = this.clock.runMs();
    return events;
  }

  /**
   * The power switch. On starts the software, off drops the carrier and a trip at once. Returns what began, or null when
   * nothing changed.
   */
  setPower(isOn: boolean): 'booting' | 'shutting-down' | 'boot-stopped' | null {
    const { state, memory } = this;
    if (isOn) {
      if (state.isBooting) return null;
      memory.powerDownStartedMs = null;
      if (state.isPowered) return null;
      state.isBooting = true;
      memory.bootStartedMs = this.clock.runMs();
      return 'booting';
    }
    const wasBooting = state.isBooting;
    if (memory.supply === 'restarting') delete memory.supply;
    state.isTransmitting = false;
    state.isFaulted = false;
    state.isBooting = false;
    memory.bootStartedMs = null;
    memory.powerDownStartedMs = this.clock.runMs();
    return wasBooting ? 'boot-stopped' : 'shutting-down';
  }

  /** Time until the software has started, ms. */
  get bootRemainingMs(): number {
    const { bootStartedMs } = this.memory;
    return this.state.isBooting && bootStartedMs !== null ? Math.max(0, MODEM_BOOT_MS - (this.clock.runMs() - bootStartedMs)) : 0;
  }

  /** The carrier key. False: refused, because the modem is off, starts up or shuts down. */
  setKeyed(isOn: boolean): boolean {
    const { state } = this;
    if (isOn && (this.memory.supply || !state.isPowered || state.isBooting || this.memory.powerDownStartedMs !== null)) return false;
    state.isTransmitting = isOn;
    this.checkBudget();
    return true;
  }

  /** Changes the carrier. A keyed modem trips when the new one is over the budget. */
  configure(carrier: Partial<IfCarrier>): void {
    this.state.carrier = { ...this.state.carrier, ...carrier };
    this.checkBudget();
  }

  /** The reset button. It takes a moment and works only with the key off. */
  resetFault(): void {
    this.memory.resetStartedMs = this.clock.runMs();
  }

  /** Share of the output budget the carrier uses, percent. A wider carrier at the same power uses more. */
  get budgetPercent(): number {
    const { power, bandwidth } = this.state.carrier;
    return Math.round(100 * dbToLinearPower(power + linearPowerToDb(bandwidth / 1e6) - BUDGET_DBM));
  }

  /** The intermittent fault has the carrier off now. */
  get isInDropout(): boolean {
    const { faultCycleStartedMs } = this.memory;
    if (!this.state.hasIntermittentFault || faultCycleStartedMs === null) return false;
    const now = this.clock.runMs();
    const onMs = FAULT_ON_MS + FAULT_VARIATION_MS * Math.sin(this.config.unit * 12.9898 + Math.floor(now / FAULT_VARIATION_PERIOD_MS));
    return (now - faultCycleStartedMs) % (onMs + FAULT_OFF_MS) >= onMs;
  }

  /** The carrier that leaves the modem now, to the up-converter or in loopback, or null. */
  get output(): IfCarrier | null {
    const { isTransmitting, isFaulted, carrier } = this.state;
    if (this.memory.supply || !isTransmitting || isFaulted || this.isInDropout) return null;
    if (!this.memory.isOnInternalReference) return carrier;
    const ppm = this.config.internalReferencePpm ?? MODULATOR_INTERNAL_REFERENCE_PPM;
    return { ...carrier, frequency: (carrier.frequency * (1 + ppm / 1e6)) as IfCarrier['frequency'] };
  }

  conditions(): ModulatorCondition[] {
    const { state } = this;
    const found: ModulatorCondition[] = [];
    if (this.memory.supply === 'lost') return found;
    if (this.memory.isOnInternalReference && state.isPowered) found.push({ code: 'modulator.internal-reference' });
    if (state.isFaulted) found.push({ code: 'modulator.faulted' });
    // A modem that is off reports nothing. The fault is still there when it is on again.
    if (state.hasIntermittentFault && state.isPowered) found.push({ code: 'modulator.intermittent-fault' });
    if (state.isLoopback) found.push({ code: 'modulator.loopback' });
    if (state.isTransmitting) {
      const percent = this.budgetPercent;
      if (percent > 100) found.push({ code: 'modulator.over-budget', percent });
      if (percent > BUDGET_WARNING_PERCENT) found.push({ code: 'modulator.near-budget', percent });
    }
    return found;
  }

  snapshot(): { state: ModulatorState; memory: ModulatorMemory } {
    return structuredClone({ state: { ...this.state }, memory: this.memory });
  }

  restore(saved: { state: ModulatorState; memory?: ModulatorMemory }): void {
    replaceState(this.state, structuredClone(saved.state));
    this.memory = saved.memory ? { ...saved.memory } : initialMemory();
  }

  /** Without a supply nothing runs. A modem that was switched on starts its software again, which also clears a trip. */
  private followSupply(hasSupply: boolean): void {
    const { state, memory } = this;
    if (!hasSupply) {
      memory.supply = 'lost';
      // A start that was under way, or begins now, waits for the supply.
      if (state.isBooting) memory.bootStartedMs = this.clock.runMs();
      return;
    }
    if (memory.supply !== 'lost') return;
    const isSwitchedOn = state.isBooting || (state.isPowered && memory.powerDownStartedMs === null);
    if (!isSwitchedOn) {
      delete memory.supply;
      return;
    }
    memory.supply = 'restarting';
    state.isPowered = false;
    state.isBooting = true;
    state.isFaulted = false;
    memory.bootStartedMs = this.clock.runMs();
    memory.resetStartedMs = null;
  }

  private checkBudget(): void {
    if (this.state.isTransmitting && this.budgetPercent > 100) this.state.isFaulted = true;
  }

  /** A run time that started again also ends the wait: the rest of it can never pass. */
  private isDue(startedMs: number | null, durationMs: number): boolean {
    if (startedMs === null) return false;
    const elapsedMs = this.clock.runMs() - startedMs;
    return elapsedMs >= durationMs || elapsedMs < 0;
  }
}
