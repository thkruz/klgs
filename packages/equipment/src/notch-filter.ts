import type { EquipmentContext } from './context';
import { carrierTransmission, notchPowerResponse, transmissionLossDb } from './filter-response';
import { replaceState } from './restore';
import { SignalOrigin } from './signal-origin';
import type { dB, dBm, IfCarrier, MHz } from './units';

export interface NotchConfig {
  centerFrequency: MHz; // IF, typically 950 to 2150
  bandwidth: MHz; // 0.1 to 50
  depth: dB; // 1 to 60
  enabled: boolean;
}

export interface NotchFilterState {
  isPowered: boolean;
  notches: [NotchConfig, NotchConfig, NotchConfig];
}

/** The filter has no memory outside its state. */
export type NotchFilterMemory = Record<string, never>;

export interface NotchFilterInput {
  /** Output of the IF filter. */
  carriers: readonly IfCarrier[];
}

/** `first` and `second` count notches from 1. */
export type NotchFilterCondition = { code: 'notch-filter.overlap'; first: number; second: number };

/** An operator command that changed something. `notch` counts from 1. */
export type NotchFilterAction =
  | { code: 'notch-filter.power'; isPowered: boolean }
  | ({ code: 'notch-filter.notch-changed'; notch: number } & NotchConfig);

/** Butterworth order of each notch's stop band (steep, as a tunable notch is) */
export const NOTCH_ORDER = 4;

export const DEFAULT_NOTCH: Readonly<NotchConfig> = {
  centerFrequency: 1500 as MHz,
  bandwidth: 1 as MHz,
  depth: 20 as dB,
  enabled: false,
};

/** Power response of a set of notches as a function of f: the product of each. */
export function notchSetResponse(notches: readonly NotchConfig[]): (f: number) => number {
  const each = notches.map((n) => notchPowerResponse(n.centerFrequency * 1e6, n.bandwidth * 1e6, n.depth, NOTCH_ORDER));
  return (f) => {
    let h = 1;
    for (const response of each) h *= response(f);
    return h;
  };
}

/** Power the notches take off a carrier, dB: the overlap of their stop bands with its spectrum. */
export function notchCarrierLossDb(frequencyHz: number, bandwidthHz: number, notches: readonly NotchConfig[]): number {
  if (notches.length === 0) return 0;
  return Math.min(200, transmissionLossDb(carrierTransmission(frequencyHz, bandwidthHz, notchSetResponse(notches))));
}

/** Three tunable notches, between the IF filter and the AGC. Unpowered, carriers pass unchanged. */
export class NotchFilter {
  state: NotchFilterState;
  outputs: IfCarrier[] = [];

  static defaultState(): NotchFilterState {
    return {
      isPowered: true,
      notches: [
        { ...DEFAULT_NOTCH, centerFrequency: 1200 as MHz },
        { ...DEFAULT_NOTCH, centerFrequency: 1500 as MHz },
        { ...DEFAULT_NOTCH, centerFrequency: 1800 as MHz },
      ],
    };
  }

  constructor(_ctx: EquipmentContext, state: NotchFilterState = NotchFilter.defaultState(), _memory?: NotchFilterMemory) {
    this.state = state;
  }

  snapshot(): { state: NotchFilterState; memory: NotchFilterMemory } {
    const [a, b, c] = this.state.notches;
    return { state: { ...this.state, notches: [{ ...a }, { ...b }, { ...c }] }, memory: {} };
  }

  /** Puts a snapshot back, as saved. The last outputs stay until the next step. */
  restore(saved: { state: NotchFilterState; memory?: NotchFilterMemory }): void {
    replaceState(this.state, saved.state);
  }

  setPower(isPowered: boolean): NotchFilterAction | null {
    const wasPowered = this.state.isPowered;
    this.state.isPowered = isPowered;
    return isPowered === wasPowered ? null : { code: 'notch-filter.power', isPowered };
  }

  /** `index` is 0 to 2; others are ignored. */
  setNotch(index: number, config: Partial<NotchConfig>): NotchFilterAction | null {
    if (index < 0 || index > 2) return null;
    const previous = this.state.notches[index];
    const next = { ...previous, ...config };
    this.state.notches[index] = next;
    const isChanged =
      next.centerFrequency !== previous.centerFrequency || next.bandwidth !== previous.bandwidth || next.depth !== previous.depth || next.enabled !== previous.enabled;
    return isChanged ? { code: 'notch-filter.notch-changed', notch: index + 1, ...next } : null;
  }

  getNotch(index: number): NotchConfig {
    return this.state.notches[index] ?? DEFAULT_NOTCH;
  }

  update(input: NotchFilterInput): void {
    const active = this.state.isPowered ? this.state.notches.filter((n) => n.enabled) : [];
    this.outputs = input.carriers.map((c) => {
      if (active.length === 0) return { ...c, origin: SignalOrigin.NOTCH_FILTER };
      const lossDb = notchCarrierLossDb(c.frequency, c.bandwidth, active);
      return { ...c, power: (c.power - lossDb) as dBm, notchLossDb: (c.notchLossDb ?? 0) + lossDb, origin: SignalOrigin.NOTCH_FILTER };
    });
  }

  conditions(): NotchFilterCondition[] {
    const { notches } = this.state;
    const found: NotchFilterCondition[] = [];
    // Unpowered notches cut nothing, so there is nothing to clash.
    if (!this.state.isPowered) return found;
    for (let i = 0; i < notches.length; i++) {
      for (let j = i + 1; j < notches.length; j++) {
        const a = notches[i];
        const b = notches[j];
        if (!a.enabled || !b.enabled) continue;
        if (a.centerFrequency + a.bandwidth / 2 > b.centerFrequency - b.bandwidth / 2 && a.centerFrequency - a.bandwidth / 2 < b.centerFrequency + b.bandwidth / 2) {
          found.push({ code: 'notch-filter.overlap', first: i + 1, second: j + 1 });
        }
      }
    }
    return found;
  }
}
