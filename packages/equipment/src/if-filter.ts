import type { EquipmentContext } from './context';
import { bandpassPowerResponse, carrierTransmission, transmissionLossDb } from './filter-response';
import { replaceState } from './restore';
import { SignalOrigin } from './signal-origin';
import type { dBm, Hertz, IfCarrier, MHz } from './units';

export interface FilterBandwidthConfig {
  bandwidth: MHz;
  noiseFloor: number; // dBm
  insertionLoss: number; // dB
  label: string;
}

/** The bank's settings, by index. The insertion losses are assumed. */
export const FILTER_BANDWIDTH_CONFIGS: readonly FilterBandwidthConfig[] = [
  { bandwidth: 0.0001 as MHz, noiseFloor: -154, insertionLoss: 6.0, label: '100 Hz' },
  { bandwidth: 0.0005 as MHz, noiseFloor: -147, insertionLoss: 5.5, label: '500 Hz' },
  { bandwidth: 0.001 as MHz, noiseFloor: -144, insertionLoss: 5.0, label: '1 kHz' },
  { bandwidth: 0.01 as MHz, noiseFloor: -134, insertionLoss: 4.0, label: '10 kHz' },
  { bandwidth: 0.03 as MHz, noiseFloor: -129, insertionLoss: 3.5, label: '30 kHz' },
  { bandwidth: 0.1 as MHz, noiseFloor: -124, insertionLoss: 3.2, label: '100 kHz' },
  { bandwidth: 0.2 as MHz, noiseFloor: -121, insertionLoss: 3.0, label: '200 kHz' },
  { bandwidth: 0.5 as MHz, noiseFloor: -117, insertionLoss: 2.9, label: '500 kHz' },
  { bandwidth: 1 as MHz, noiseFloor: -114, insertionLoss: 2.8, label: '1 MHz' },
  { bandwidth: 2 as MHz, noiseFloor: -111, insertionLoss: 2.6, label: '2 MHz' },
  { bandwidth: 5 as MHz, noiseFloor: -107, insertionLoss: 2.4, label: '5 MHz' },
  { bandwidth: 10 as MHz, noiseFloor: -104, insertionLoss: 2.2, label: '10 MHz' },
  { bandwidth: 20 as MHz, noiseFloor: -101, insertionLoss: 2.0, label: '20 MHz' },
  { bandwidth: 40 as MHz, noiseFloor: -98, insertionLoss: 1.8, label: '40 MHz' },
  { bandwidth: 80 as MHz, noiseFloor: -95, insertionLoss: 1.6, label: '80 MHz' },
  { bandwidth: 160 as MHz, noiseFloor: -92, insertionLoss: 1.5, label: '160 MHz' },
  { bandwidth: 320 as MHz, noiseFloor: -89, insertionLoss: 1.5, label: '320 MHz' },
];

/** Default Butterworth order of the passband */
export const DEFAULT_IF_FILTER_ORDER = 6;
const INSERTION_LOSS_ALARM_DB = 3.0;

export interface IfFilterState {
  isPowered: boolean;
  bandwidthIndex: number;
  bandwidth: MHz;
  insertionLoss: number; // dB
  noiseFloor: number; // dBm
  /** Passband centre, MHz. Absent: the filter is centred on each carrier it passes. */
  centerFrequency?: MHz;
  /** Butterworth order (default 6) */
  order?: number;
}

/** The filter has no memory outside its state. */
export type IfFilterMemory = Record<string, never>;

export interface IfFilterInput {
  /** Output of the LNB. */
  carriers: readonly IfCarrier[];
  /** Transmit IF from modems switched to IF loopback that are on air. */
  loopbackCarriers: readonly IfCarrier[];
}

export type IfFilterCondition = { code: 'if-filter.insertion-loss-high'; insertionLossDb: number };

/** Selectable bandpass filter at the head of the IF chain. */
export class IfFilter {
  state: IfFilterState;
  outputs: IfCarrier[] = [];

  static defaultState(): IfFilterState {
    return { isPowered: true, bandwidthIndex: 12, bandwidth: 20 as MHz, insertionLoss: 2.0, noiseFloor: -101 };
  }

  constructor(_ctx: EquipmentContext, state: IfFilterState = IfFilter.defaultState(), _memory?: IfFilterMemory) {
    this.state = state;
    this.applyConfig();
  }

  snapshot(): { state: IfFilterState; memory: IfFilterMemory } {
    return { state: { ...this.state }, memory: {} };
  }

  /** Puts a snapshot back, as saved. The last outputs stay until the next step. */
  restore(saved: { state: IfFilterState; memory?: IfFilterMemory }): void {
    replaceState(this.state, saved.state);
  }

  /** Selects a setting of the bank. */
  setBandwidthIndex(index: number): void {
    this.state.bandwidthIndex = Math.round(index);
    this.applyConfig();
  }

  get config(): FilterBandwidthConfig {
    return FILTER_BANDWIDTH_CONFIGS[this.state.bandwidthIndex];
  }

  /**
   * Each carrier pays the insertion loss plus the overlap of the passband with its spectrum. Its `bandwidth` is
   * clipped to the part inside the -3 dB passband, which a demodulator checks against its FEC's tolerance.
   */
  update(input: IfFilterInput): void {
    const widthHz = this.state.bandwidth * 1e6;
    const order = this.state.order ?? DEFAULT_IF_FILTER_ORDER;
    const fixedCentreHz = this.state.centerFrequency !== undefined ? this.state.centerFrequency * 1e6 : null;

    // Nothing gets through a bank without power.
    const carriers = this.state.isPowered ? [...input.carriers, ...input.loopbackCarriers] : [];
    this.outputs = carriers.map((c) => {
      const centreHz = fixedCentreHz ?? c.frequency;
      const transmission = carrierTransmission(c.frequency, c.bandwidth, bandpassPowerResponse(centreHz, widthHz, order));
      const skirtLossDb = Math.min(200, transmissionLossDb(transmission));
      const low = Math.max(c.frequency - c.bandwidth / 2, centreHz - widthHz / 2);
      const high = Math.min(c.frequency + c.bandwidth / 2, centreHz + widthHz / 2);
      return {
        ...c,
        bandwidth: Math.max(0, Math.min(c.bandwidth, high - low)) as Hertz,
        occupiedBandwidth: c.occupiedBandwidth ?? c.bandwidth,
        power: (c.power - this.state.insertionLoss - skirtLossDb) as dBm,
        origin: SignalOrigin.IF_FILTER_BANK,
      };
    });
  }

  conditions(): IfFilterCondition[] {
    const { insertionLoss, isPowered } = this.state;
    if (!isPowered) return [];
    return insertionLoss > INSERTION_LOSS_ALARM_DB ? [{ code: 'if-filter.insertion-loss-high', insertionLossDb: insertionLoss }] : [];
  }

  private applyConfig(): void {
    const { bandwidth, insertionLoss, noiseFloor } = this.config;
    Object.assign(this.state, { bandwidth, insertionLoss, noiseFloor });
  }
}
