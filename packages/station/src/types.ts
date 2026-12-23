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
