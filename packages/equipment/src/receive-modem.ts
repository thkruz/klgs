/** One receive modem: a demodulator with its power switch, tuning and automatic frequency control. */
import type { EquipmentContext } from './context';
import { Demodulator } from './demodulator';
import type { DemodulatorConfig, DemodulatorInput, DemodulatorReading, DemodulatorSnapshot, DemodulatorTuning, LockHistory } from './demodulator';
import { T0_K, thermalNoiseDbm } from './noise';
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

/** The line of a modem whose IF input is open: no carrier, only thermal noise at 290 K. */
export const openLine = (): ReceiveLine => ({ carriers: [], noiseDbm: (bandwidthHz) => thermalNoiseDbm(T0_K, bandwidthHz) });

/**
 * Default frequency error of a receive modem on its own oscillator, parts per million: the stated stability of the
 * Comtech CDD-564L, which has only an internal reference.
 */
export const RECEIVE_MODEM_INTERNAL_REFERENCE_PPM = 0.06;

export interface ReceiveModemConfig extends DemodulatorConfig {
  /** Signed frequency error without the external reference, parts per million. Default RECEIVE_MODEM_INTERNAL_REFERENCE_PPM. */
  internalReferencePpm?: number;
}

export interface ReceiveModemInput {
  hasSupply: boolean;
  /** False: the external 10 MHz is missing and the modem tunes on its own oscillator. Default true. */
  hasReference?: boolean;
  /** Null: no cable to a front end. */
  line: ReceiveLine | null;
}

export type ReceiveModemEvent = 'locked' | 'lock-lost';

export interface ReceiveModemMemory {
  /** Lock at the last step. Null before the first one. */
  wasLocked: boolean | null;
  /** There at the last step when the modem ran on its own oscillator. */
  isOnInternalReference?: true;
  demodulator: DemodulatorSnapshot;
}

export class ReceiveModem {
  readonly demodulator: Demodulator;
  private wasLocked: boolean | null;
  private isOnInternalReference: boolean;

  constructor(
    context: EquipmentContext,
    private readonly config: ReceiveModemConfig,
    /** A host with its own state format passes an object of accessors. */
    readonly state: ReceiveModemState,
    memory?: ReceiveModemMemory
  ) {
    this.demodulator = new Demodulator(context, config, memory?.demodulator);
    this.wasLocked = memory?.wasLocked ?? null;
    this.isOnInternalReference = memory?.isOnInternalReference ?? false;
  }

  /** One step: moves the tuning, then brings the lock up to the present. Returns a change of lock, never for the first step. */
  update(input: ReceiveModemInput): ReceiveModemEvent | null {
    const { state } = this;
    this.setReference(input.hasReference ?? true);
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

  /** The reading at this moment, also between steps. Null when nothing is connected. Without `hasReference` the last step's holds. */
  read({ hasSupply, hasReference, line }: ReceiveModemInput): DemodulatorReading | null {
    if (hasReference !== undefined) this.setReference(hasReference);
    return line && this.demodulator.update({ ...line, isPowered: this.state.isPowered && hasSupply }, this.actualTuning);
  }

  /** The lock on the present tuning, or null when there was none. */
  lockHistory(hasSupply: boolean): LockHistory | null {
    return this.demodulator.lockHistory(this.state.isPowered && hasSupply, this.actualTuning);
  }

  snapshot(): { state: ReceiveModemState; memory: ReceiveModemMemory } {
    const { isPowered, isAfcEnabled, tuning } = this.state;
    return structuredClone({ state: { isPowered, isAfcEnabled, tuning }, memory: { wasLocked: this.wasLocked, ...(this.isOnInternalReference && { isOnInternalReference: true as const }), demodulator: this.demodulator.snapshot() } });
  }

  restore(saved: { state: ReceiveModemState; memory?: ReceiveModemMemory }): void {
    replaceState(this.state, structuredClone(saved.state));
    if (!saved.memory) return;
    this.wasLocked = saved.memory.wasLocked;
    this.isOnInternalReference = saved.memory.isOnInternalReference ?? false;
    this.demodulator.restore(saved.memory.demodulator);
  }

  private followCarrier(input: ReceiveModemInput): void {
    const reading = this.read(input);
    const stepHz = reading ? Demodulator.afcStepHz(reading) : 0;
    if (stepHz === 0) return;
    this.state.tuning = { ...this.state.tuning, centerHz: this.state.tuning.centerHz + stepHz };
    this.demodulator.followTuning(this.actualTuning);
  }

  /** Where the modem really listens: the set tuning, moved by the error of its own oscillator when it runs on that. */
  private get actualTuning(): DemodulatorTuning {
    const { tuning } = this.state;
    if (!this.isOnInternalReference) return tuning;
    const ppm = this.config.internalReferencePpm ?? RECEIVE_MODEM_INTERNAL_REFERENCE_PPM;
    return { ...tuning, centerHz: tuning.centerHz * (1 + ppm / 1e6) };
  }

  /** The change of oscillator is not a retune, so the lock history stays. */
  private setReference(hasReference: boolean): void {
    if (this.isOnInternalReference === !hasReference) return;
    const isSameTuning = this.demodulator.isHistoryOf(this.actualTuning);
    this.isOnInternalReference = !hasReference;
    if (isSameTuning) this.demodulator.followTuning(this.actualTuning);
  }
}
