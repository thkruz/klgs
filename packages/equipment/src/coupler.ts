import { dbToLinearPower, linearPowerToDb } from './db';
import { replaceState } from './restore';
import { TapPoint } from './tap-points';
import type { BaseCarrier, IfFrequency, RfFrequency } from './units';

export interface CouplerState {
  /** Always true: the coupler is passive. */
  isPowered: boolean;
  isEngineeringMode: boolean;
  tapPointA: TapPoint;
  tapPointB: TapPoint;
  availableTapPointsA: TapPoint[];
  availableTapPointsB: TapPoint[];
  /** Coupling factors, dB (negative). */
  couplingFactorA: number;
  couplingFactorB: number;
  isEnabledA: boolean;
  isEnabledB: boolean;
  isActiveA: boolean;
  isActiveB: boolean;
}

/** The coupler has no memory outside its state. */
export type CouplerMemory = Record<string, never>;

export type CouplerCondition = { code: 'coupler.same-tap'; tapPoint: TapPoint };

/** The carriers on the line at each tap point. */
export type TapCarriers = Readonly<Record<TapPoint, readonly BaseCarrier[]>>;

/** What a coupled port delivers: the strongest carrier's frequency and the composite carrier power. */
export interface CouplerOutput {
  /** Hz. 0 when nothing is on the line. */
  frequency: RfFrequency | IfFrequency;
  /** dBm. -Infinity when nothing is on the line. */
  power: number;
}

const NORMAL_TAPS: readonly TapPoint[] = [TapPoint.TX_IF, TapPoint.RX_IF];

/** Two selectable test ports that sample the chain for an analyzer. */
export class Coupler {
  state: CouplerState;

  static defaultState(): CouplerState {
    return {
      isPowered: true,
      isEngineeringMode: false,
      tapPointA: TapPoint.TX_IF,
      tapPointB: TapPoint.RX_IF,
      availableTapPointsA: [...NORMAL_TAPS],
      availableTapPointsB: [...NORMAL_TAPS],
      couplingFactorA: -30,
      couplingFactorB: -20,
      isEnabledA: false,
      isEnabledB: true,
      isActiveA: false,
      isActiveB: true,
    };
  }

  constructor(state: CouplerState = Coupler.defaultState(), _memory?: CouplerMemory) {
    this.state = state;
  }

  snapshot(): { state: CouplerState; memory: CouplerMemory } {
    return { state: structuredClone(this.state), memory: {} };
  }

  /** Puts a snapshot back, as saved. */
  restore(saved: { state: CouplerState; memory?: CouplerMemory }): void {
    replaceState(this.state, saved.state);
  }

  update(): void {
    const { state } = this;
    state.isActiveA = state.isEnabledA && isTapPoint(state.tapPointA);
    state.isActiveB = state.isEnabledB && isTapPoint(state.tapPointB);
  }

  setTapPointA(tapPoint: TapPoint): void {
    this.state.tapPointA = tapPoint;
    this.update();
  }

  setTapPointB(tapPoint: TapPoint): void {
    this.state.tapPointB = tapPoint;
    this.update();
  }

  setEnabledA(isEnabled: boolean): void {
    this.state.isEnabledA = isEnabled;
    this.update();
  }

  setEnabledB(isEnabled: boolean): void {
    this.state.isEnabledB = isEnabled;
    this.update();
  }

  /** Engineering mode offers every tap point; otherwise only the two IF taps. */
  setEngineeringMode(isEnabled: boolean): void {
    this.state.isEngineeringMode = isEnabled;
    const taps = isEnabled ? Object.values(TapPoint) : NORMAL_TAPS;
    this.state.availableTapPointsA = [...taps];
    this.state.availableTapPointsB = [...taps];
    this.update();
  }

  outputA(taps: TapCarriers): CouplerOutput {
    return coupled(taps[this.state.tapPointA] ?? [], this.state.couplingFactorA);
  }

  outputB(taps: TapCarriers): CouplerOutput {
    return coupled(taps[this.state.tapPointB] ?? [], this.state.couplingFactorB);
  }

  conditions(): CouplerCondition[] {
    const { tapPointA, tapPointB } = this.state;
    return tapPointA === tapPointB ? [{ code: 'coupler.same-tap', tapPoint: tapPointA }] : [];
  }
}

function isTapPoint(tapPoint: TapPoint): boolean {
  return Object.values(TapPoint).includes(tapPoint);
}

function coupled(carriers: readonly BaseCarrier[], couplingFactorDb: number): CouplerOutput {
  const signals = carriers as readonly (BaseCarrier & { frequency: RfFrequency | IfFrequency })[];
  if (signals.length === 0) return { frequency: 0 as RfFrequency, power: Number.NEGATIVE_INFINITY };
  const strongest = signals.reduce((a, b) => (b.power > a.power ? b : a));
  const totalMw = signals.reduce((sum, c) => sum + dbToLinearPower(c.power), 0);
  return { frequency: strongest.frequency, power: linearPowerToDb(totalMw) - Math.abs(couplingFactorDb) };
}
