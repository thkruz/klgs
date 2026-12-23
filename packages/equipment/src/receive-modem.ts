/** One receive modem: a demodulator with its power switch, tuning and automatic frequency control. */
import type { EquipmentContext } from './context';
import { Demodulator } from './demodulator';
import type { DemodulatorConfig, DemodulatorInput, DemodulatorReading, DemodulatorSnapshot, DemodulatorTuning, LockHistory } from './demodulator';
import { replaceState } from './restore';

export interface ReceiveModemState {
  /** The power switch. */
  isPowered: boolean;
  /** Automatic frequency control moves the tuning toward the carrier. */
  isAfcEnabled: boolean;
  tuning: DemodulatorTuning;
}

/** What the receive chain gives a modem. `RfFrontEnd.receiveLine` makes it. */
export type ReceiveLine = Omit<DemodulatorInput, 'isPowered'>;

export interface ReceiveModemInput {
  hasSupply: boolean;
  /** Null: no cable to a front end. */
  line: ReceiveLine | null;
}

export type ReceiveModemEvent = 'locked' | 'lock-lost';

export interface ReceiveModemMemory {
  /** Lock at the last step. Null before the first one. */
  wasLocked: boolean | null;
  demodulator: DemodulatorSnapshot;
}

export class ReceiveModem {
  readonly demodulator: Demodulator;
  private wasLocked: boolean | null;

  constructor(
    context: EquipmentContext,
    config: DemodulatorConfig,
    /** A host with its own state format passes an object of accessors. */
    readonly state: ReceiveModemState,
    memory?: ReceiveModemMemory
  ) {
    this.demodulator = new Demodulator(context, config, memory?.demodulator);
    this.wasLocked = memory?.wasLocked ?? null;
  }

  /** One step: moves the tuning, then brings the lock up to the present. Returns a change of lock, never for the first step. */
  update(input: ReceiveModemInput): ReceiveModemEvent | null {
    const { state } = this;
    const isLive = state.isPowered && input.hasSupply;
    if (isLive && state.isAfcEnabled) this.followCarrier(input);

    const isLocked = isLive && this.read(input)?.lock === 'locked';
    // A modem without power forgets its lock, also when nothing is connected.
    if (!isLive) this.lockHistory(input.hasSupply);
    const before = this.wasLocked;
    this.wasLocked = isLocked;
    if (before === null || before === isLocked) return null;
    return isLocked ? 'locked' : 'lock-lost';
  }

  /** The reading at this moment, also between steps. Null when nothing is connected. */
  read({ hasSupply, line }: ReceiveModemInput): DemodulatorReading | null {
    return line && this.demodulator.update({ ...line, isPowered: this.state.isPowered && hasSupply }, this.state.tuning);
  }

  /** The lock on the present tuning, or null when there was none. */
  lockHistory(hasSupply: boolean): LockHistory | null {
    return this.demodulator.lockHistory(this.state.isPowered && hasSupply, this.state.tuning);
  }

  snapshot(): { state: ReceiveModemState; memory: ReceiveModemMemory } {
    const { isPowered, isAfcEnabled, tuning } = this.state;
    return structuredClone({ state: { isPowered, isAfcEnabled, tuning }, memory: { wasLocked: this.wasLocked, demodulator: this.demodulator.snapshot() } });
  }

  restore(saved: { state: ReceiveModemState; memory?: ReceiveModemMemory }): void {
    replaceState(this.state, structuredClone(saved.state));
    if (!saved.memory) return;
    this.wasLocked = saved.memory.wasLocked;
    this.demodulator.restore(saved.memory.demodulator);
  }

  private followCarrier(input: ReceiveModemInput): void {
    const reading = this.read(input);
    const stepHz = reading ? Demodulator.afcStepHz(reading) : 0;
    if (stepHz === 0) return;
    this.state.tuning = { ...this.state.tuning, centerHz: this.state.tuning.centerHz + stepHz };
    this.demodulator.followTuning(this.state.tuning);
  }
}
