// Shared between Ground and the SignalBench renderer. RF levels here are a
// relative training model, never a calibration of the physical antenna or LNA.
export const paths = {
  nominal: { label: 'Nominal', gainDbi: 6, lossDb: 2, lnaDb: 12 },
  feed: { label: 'Lossy feed', gainDbi: 6, lossDb: 14, lnaDb: 12 },
  bypass: { label: 'LNA bypass', gainDbi: 6, lossDb: 2, lnaDb: 0 },
  stowed: { label: 'Antenna stowed', gainDbi: -14, lossDb: 2, lnaDb: 12 },
} as const;
export type PathId = keyof typeof paths;
export function linkModel(id: PathId) {
  const p = paths[id];
  const net = (x: (typeof paths)[PathId]) => x.gainDbi - x.lossDb + x.lnaDb;
  // Only the difference from nominal affects the DSP. No hardware writes.
  return { ...p, deltaDb: Math.min(0, net(p) - net(paths.nominal)), txEirpDbm: 30 - p.lossDb + p.gainDbi };
}

export interface Receiver {
  state: 'running' | 'idle' | 'starting' | 'error' | 'stalled';
  input: 'hackrf' | 'mixed' | 'simulation';
  path: PathId;
  clkin: boolean | null;
  hz: number | null;
  mode: string;
  rate: number | null;
  lna: number | null;
  vga: number | null;
  power: number | null;
  audio: boolean;
  loss: boolean | null;
}
export interface StationView {
  status: 'unavailable' | 'closed' | 'opening' | 'connected' | 'stale' | 'failed';
  receiver: Receiver | null;
  reference: boolean;
  canOpen: boolean;
  telemetry?: TelemetryView;
}

export type Downlink = 'bench' | 'hackrf';
export interface TelemetryView {
  mode: Downlink | 'off';
  ready: boolean;
  received: number;
  rejected: number;
  ageMs: number | null;
  apid: number | null;
  seq: number | null;
}

/** The station's receive equipment, read only. Levels are null without a carrier. */
export interface ReceiveChainView {
  lnb: { powered: boolean; referenceLocked: boolean; gainDb: number; noiseTemperatureK: number };
  gpsdo: { locked: boolean; warmingUp: boolean };
  ifBandwidthHz: number;
  agcGainDb: number;
  /** Carrier level at the LNA input and at the end of the chain. */
  lnaInputDbm: number | null; outputDbm: number | null;
  /** Null while nothing can receive. */
  systemTemperatureK: number | null;
  /** Condition codes of the receive devices, such as `lnb.powered-off`. */
  conditions: string[];
}

/** One pass as the station's ephemeris and mask give it. */
export interface PredictedPass {
  aosMs: number;
  losMs: number;
  maxElevationDeg: number;
}

/** What the station's own receiver and dish encoders read. Null values: no signal was received. */
export interface MeasuredPass {
  /** First and last moment with a signal. `losMs` is null while the contact is open. */
  aosMs: number | null;
  losMs: number | null;
  /** Highest elevation of the dish while it received the signal. */
  maxElevationDeg: number | null;
  peakCarrierDbm: number | null;
  /** Margin over the Eb/N0 the downlink needs. */
  peakMarginDb: number | null;
  /** Lowest margin while there was a signal. */
  minMarginDb: number | null;
}

/** One contact, from the predicted AOS or an earlier signal to the predicted LOS or a later signal. Times are UTC. */
export interface ContactRecord {
  id: number;
  open: boolean;
  /** The station did not run during a part of the contact, so the measured values and the counts miss that part. */
  interrupted: boolean;
  /** Null for a signal that no pass predicts. */
  predicted: PredictedPass | null;
  measured: MeasuredPass;
  /** Time with a margin of 0 dB or more, with a signal below that, and without a signal, s. */
  lockedS: number;
  weakS: number;
  noSignalS: number;
  /** `lost`: missing in the sequence counts between two received frames of this contact. */
  downlinkFrames: { received: number; lost: number };
  /** The station cannot know which of its frames arrived. */
  uplinkFrames: { sent: number };
  /**
   * Commands of the operators. `acknowledged`: the spacecraft answered. `rejected`: those of them that it did not carry
   * out. A command sent again counts once.
   */
  commands: { sent: number; acknowledged: number; rejected: number };
}
