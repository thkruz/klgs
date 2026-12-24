import { dbToPowerRatio, linearPolarizationLossWithXpdDb } from 'rftk';
import type { EquipmentContext } from './context';
import { dbToLinearPower, linearPowerToDb } from './db';
import { replaceState } from './restore';
import { SignalOrigin } from './signal-origin';
import type { dB, dBm, RfCarrier } from './units';

export type Polarization = null | 'H' | 'V' | 'LHCP' | 'RHCP';

export interface OmtState {
  isPowered: boolean;
  /** In state so that a fault can raise it, dB. */
  insertionLoss: dB;
  txPolarization: Polarization;
  rxPolarization: Polarization;
  /** dB, typically 25 to 35. */
  crossPolIsolation: number;
  /** Isolation below 20 dB. */
  isFaulted: boolean;
  effectiveTxPol: Polarization;
  effectiveRxPol: Polarization;
}

export interface OmtMemory {
  /** Built isolation: the spec plus 0 to 5 dB of unit scatter. */
  unitIsolationDb: number;
  /** Built insertion loss, dB. */
  nominalInsertionLossDb: number;
  /** Last transmit output. Antenna loopback receives it one step later. */
  txOut: RfCarrier[];
}

export interface OmtInput {
  /** Receive carriers at the feed. */
  rxCarriers: readonly RfCarrier[];
  /** The HPA output. */
  txCarriers: readonly RfCarrier[];
  /** The HPA's intermodulation products, for display. */
  txDistortion: readonly RfCarrier[];
  /** Null when no antenna is connected. */
  antenna: null | {
    /** Feed angle, degrees. */
    polarizationDeg: number | null;
    isLoopback: boolean;
    /** Default true. */
    isLinearFeed?: boolean;
    /** Antenna cross-polar discrimination, dB (default 30). */
    xpdDb?: number;
  };
  hpaToFeedLossDb: number;
  /** Feed loss ahead of the LNA from faults outside this unit, dB. */
  preLnaLossDb: number;
}

export interface OmtOutput {
  rx: RfCarrier[];
  tx: RfCarrier[];
  txDistortion: RfCarrier[];
}

/** The unit raises no alarms. `state.isFaulted` carries its one fault. */
export type OmtCondition = never;

/**
 * Orthomode transducer. On receive only loss above the built value is charged, because antenna gain figures are quoted
 * after the transducer. On transmit the whole loss is charged.
 */
export class Omt {
  state: OmtState;
  outputs: OmtOutput = { rx: [], tx: [], txDistortion: [] };
  private memory: OmtMemory;
  private input: OmtInput | null = null;

  static defaultState(): OmtState {
    return {
      isPowered: true,
      txPolarization: 'H',
      rxPolarization: 'V',
      effectiveTxPol: 'H',
      effectiveRxPol: 'V',
      crossPolIsolation: 28.5,
      isFaulted: false,
      insertionLoss: 0.5 as dB,
    };
  }

  /** A new unit draws its scatter from the 'omt' stream. A restored one keeps what it was built with. */
  constructor(private readonly ctx: EquipmentContext, state: OmtState = Omt.defaultState(), memory?: OmtMemory) {
    this.state = { ...Omt.defaultState(), ...state };
    this.memory = memory ? structuredClone(memory) : this.newUnit();
  }

  /** Puts a snapshot back. The last outputs and input stay until the next step. */
  restore(saved: { state: OmtState; memory?: OmtMemory }): void {
    replaceState(this.state, { ...Omt.defaultState(), ...saved.state });
    this.memory = saved.memory ? structuredClone(saved.memory) : this.newUnit();
  }

  /** A unit with no memory gets its own isolation, drawn above the figure in its settings. The 5 dB spread is assumed. */
  private newUnit(): OmtMemory {
    const unitIsolationDb = this.state.crossPolIsolation + this.ctx.random('omt').next() * 5;
    this.state.crossPolIsolation = unitIsolationDb;
    return { unitIsolationDb, nominalInsertionLossDb: this.state.insertionLoss, txOut: [] };
  }

  snapshot(): { state: OmtState; memory: OmtMemory } {
    return structuredClone({ state: this.state, memory: this.memory });
  }

  conditions(): OmtCondition[] {
    return [];
  }

  /** After a restore: what the last step was given, without processing it. */
  resume(input: OmtInput): void {
    this.input = input;
  }

  update(input: OmtInput): void {
    this.input = input;
    const { state } = this;
    this.updateEffectivePolarization(input.antenna?.polarizationDeg ?? null);

    if (input.antenna) {
      // A fault written into state lowers the isolation. Nothing raises it above the built value.
      state.crossPolIsolation = Math.min(state.crossPolIsolation, this.memory.unitIsolationDb);
      state.isFaulted = state.crossPolIsolation < 20;
    } else {
      state.isFaulted = true;
    }

    // Circular feed: handedness is judged once, at the antenna feed, so this unit passes it through.
    const isCircular = state.rxPolarization === 'LHCP' || state.rxPolarization === 'RHCP';
    const excess = this.excessRxInsertionLossDb;
    const isAngleCoupled = !isCircular && (input.antenna?.isLinearFeed ?? true);
    const rx = this.receiveInput(input).map((sig) => {
      if (isAngleCoupled && (sig.polarization === 'H' || sig.polarization === 'V')) {
        // All of a linear carrier's discrimination is here, from its angle and the port's.
        const coupling = this.rxLinearCoupling(sig);
        const power = (sig.power + linearPowerToDb(coupling) - excess) as dBm;
        // Below half, the other port takes more of it than this one.
        return coupling < 0.5 ? { ...sig, power, isDegraded: true, origin: SignalOrigin.OMT_RX } : { ...sig, power };
      }
      if (!isCircular && sig.polarization !== state.effectiveRxPol) {
        return { ...sig, power: (sig.power - state.crossPolIsolation - excess) as dBm, isDegraded: true, origin: SignalOrigin.OMT_RX };
      }
      return excess > 0 ? { ...sig, power: (sig.power - excess) as dBm } : sig;
    });

    const txLoss = state.insertionLoss + input.hpaToFeedLossDb;
    const toFeed = (sig: RfCarrier): RfCarrier => ({
      ...sig,
      power: (sig.power - txLoss) as dBm,
      polarization: state.txPolarization,
      origin: SignalOrigin.OMT_TX,
    });
    this.outputs = { rx, tx: input.txCarriers.map(toFeed), txDistortion: input.txDistortion.map(toFeed) };
    this.memory.txOut = this.outputs.tx;
  }

  /** The H port is at the feed angle and V at 90 degrees to it. The switch at 'V' swaps transmit and receive. */
  get txPortOffsetDeg(): number {
    return this.state.txPolarization === 'V' ? 90 : 0;
  }

  get rxPortOffsetDeg(): number {
    return this.state.txPolarization === 'V' ? 0 : 90;
  }

  /** Receive loss above the built value, plus outside feed loss, dB. Antenna noise sees it too. */
  get excessRxInsertionLossDb(): number {
    return Math.max(0, this.state.insertionLoss - this.memory.nominalInsertionLossDb) + (this.input?.preLnaLossDb ?? 0);
  }

  /**
   * Share of a linear carrier that reaches the receive port: cos^2(psi - theta) + L sin^2(psi - theta), with psi the
   * carrier's angle (rotation, plus 90 degrees for V), theta the port angle and L the leakage of antenna, unit and rain
   * together, added as powers (Maral and Bousquet, polarization mismatch).
   */
  rxLinearCoupling(sig: { polarization: Polarization; rotation?: number; rainXpdDb?: number }): number {
    const feed = this.input?.antenna?.polarizationDeg ?? 0;
    const psi = (sig.rotation ?? feed) + (sig.polarization === 'V' ? 90 : 0);
    const theta = feed + this.rxPortOffsetDeg;
    const leak = dbToLinearPower(-(this.input?.antenna?.xpdDb ?? 30)) + dbToLinearPower(-this.state.crossPolIsolation)
      + (sig.rainXpdDb === undefined ? 0 : dbToLinearPower(-sig.rainXpdDb));
    const xpdEffDb = -linearPowerToDb(leak);
    // rftk rejects a negative XPD and a non-finite angle. Those keep the direct sum.
    if (Number.isFinite(psi - theta) && Number.isFinite(xpdEffDb) && xpdEffDb >= 0) {
      return dbToPowerRatio(-linearPolarizationLossWithXpdDb({ skewDeg: psi - theta, xpdDb: xpdEffDb }));
    }
    const d = ((psi - theta) * Math.PI) / 180;
    return Math.cos(d) ** 2 + leak * Math.sin(d) ** 2;
  }

  private receiveInput(input: OmtInput): readonly RfCarrier[] {
    if (!input.antenna) return [];
    if (!input.antenna.isLoopback) return input.rxCarriers;
    return this.memory.txOut.map((sig) => ({ ...sig, polarization: sig.polarization === 'H' ? 'V' : 'H' }));
  }

  /** Near 0 or 90 degrees the skew picks the pair. The switch at 'V' reverses it. */
  private updateEffectivePolarization(skewDeg: number | null): void {
    const { state } = this;
    if (state.rxPolarization === 'LHCP' || state.rxPolarization === 'RHCP') {
      state.effectiveTxPol = state.txPolarization;
      state.effectiveRxPol = state.rxPolarization;
      return;
    }
    if (skewDeg === null) {
      state.effectiveTxPol = null;
      state.effectiveRxPol = null;
      return;
    }
    const skew = ((skewDeg % 180) + 180) % 180;
    let tx = state.txPolarization;
    let rx: Polarization = state.rxPolarization;
    if (Math.abs(skew) < 15 || Math.abs(skew - 180) < 15) {
      tx = 'H';
      rx = 'V';
    } else if (Math.abs(skew - 90) < 15) {
      tx = 'V';
      rx = 'H';
    }
    const isReversed = state.txPolarization === 'V';
    state.effectiveTxPol = isReversed ? (tx === 'H' ? 'V' : 'H') : tx;
    state.effectiveRxPol = isReversed ? (rx === 'H' ? 'V' : 'H') : rx;
  }
}
