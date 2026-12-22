// The scripted session behind the whole front end parity fixture. It says what the outside world does and which
// operator commands are given; a driver turns that into one implementation's calls.
import { TapPoint } from '../src/tap-points';

const carrier = (signalId: string, frequency: number, power: number, polarization: 'H' | 'V', bandwidth = 5e6) => ({
  signalId,
  serverId: 1,
  frequency,
  power,
  bandwidth,
  polarization,
  modulation: 'QPSK',
  fec: '3/4',
  isDegraded: false,
  origin: 7,
  gainInPath: 0,
});

export const CABLES = { txIf: 2, bucToHpa: 1, hpaToFeed: 0.5, rxIf: 3 };

export const newWorld = () => ({
  antenna: {
    isPowered: true,
    noiseAtLnaK: 40,
    polarizationDeg: 0,
    isLoopback: false,
    isRepositioning: false,
    isLinearFeed: true,
    xpdDb: 30,
    rxCarriers: [] as ReturnType<typeof carrier>[],
  },
  txCarriers: [] as ReturnType<typeof carrier>[],
  ifLoopbackCarriers: [] as ReturnType<typeof carrier>[],
});

export type World = ReturnType<typeof newWorld>;

export interface Driver {
  world: World;
  /** Advances whole 1/60 s steps, one update after each. */
  run(seconds: number): void;
  /** An operator command or a fault, given between steps. */
  op(name: string, value?: unknown): void;
  sample(): unknown;
}

export function rfFrontEndScript(d: Driver): unknown[] {
  const samples: unknown[] = [];
  const watch = (every: number, times: number) => {
    for (let i = 0; i < times; i++) {
      d.run(every);
      samples.push(d.sample());
    }
  };
  const { world } = d;
  d.op('engineering', true);
  watch(0.5, 2);

  // Cold start: reference warm-up, then the converters pull in to it.
  d.op('gpsdoPower', false);
  d.op('lnbPower', false);
  watch(1, 1);
  d.op('gpsdoPower', true);
  d.op('gpsdoWarmup', 15);
  d.op('gnssSwitch', false);
  d.op('gnssSwitch', true);
  d.op('lnbPower', true);
  d.op('lnbGain', 60);
  d.op('bucUnlock');
  watch(1, 8);
  watch(5, 4);

  // Carriers received, one on each polarization.
  world.antenna.rxCarriers = [carrier('down', 4.1e9, -88, 'V'), carrier('cross', 4.12e9, -80, 'H')];
  watch(0.05, 3);
  watch(2, 3);
  watch(60, 3);

  d.op('lnbPower', false);
  watch(1, 2);
  d.op('lnbPower', true);
  watch(1, 6);
  watch(30, 6);

  d.op('notch', { centerFrequency: 1981, bandwidth: 2, depth: 25, enabled: true });
  watch(0.5, 4);
  d.op('filterBandwidth', 9);
  watch(0.5, 3);
  d.op('notch', { enabled: false });
  d.op('filterBandwidth', 12);
  watch(2, 2);

  // Transmit, with the HPA backed off by different amounts.
  d.op('bucGain', 40);
  world.txCarriers = [carrier('up1', 300e6, -20, 'H', 2e6), carrier('up2', 305e6, -23, 'H', 2e6)];
  watch(0.5, 2);
  d.op('hpaPower', true);
  d.op('hpaToggle');
  for (const backOff of [10, 6, 3, 0]) {
    d.op('hpaBackOff', backOff);
    watch(1, 2);
  }
  d.op('hpaBackOff', 6);
  d.op('bucMute', true);
  watch(1, 2);
  d.op('bucMute', false);
  d.op('bucPower', false);
  watch(1, 2);
  d.op('bucPower', true);
  watch(2, 4);

  // Test loops: transmitter IF into the IF filter, BUC into the LNB, antenna back into the feed.
  world.ifLoopbackCarriers = [carrier('if-loop', 1400e6, -50, 'H')];
  watch(1, 1);
  world.ifLoopbackCarriers = [];
  d.op('bucLoopback', true);
  watch(1, 2);
  d.op('bucLoopback', false);
  d.op('hpaPower', true);
  world.antenna.isLoopback = true;
  watch(0.02, 3);
  world.antenna.isLoopback = false;

  d.op('omtLoss', 2.5);
  world.antenna.noiseAtLnaK = 120;
  watch(1, 2);
  d.op('omtLoss', 0.5);
  d.op('agcBypass', true);
  watch(0.5, 1);
  d.op('agcBypass', false);
  world.antenna.isRepositioning = true;
  world.antenna.rxCarriers = [];
  watch(1.5, 3);
  world.antenna.isRepositioning = false;
  d.op('gnssSignal', false);
  watch(10, 3);
  d.op('gnssSignal', true);
  watch(3, 3);
  return samples;
}

export const TAPS = Object.values(TapPoint);

const num = (v: unknown) => (v === undefined ? null : v);

export const line = (carriers: readonly any[]) =>
  carriers.map((c) => [c.signalId, c.frequency, c.power, c.bandwidth, num(c.phaseNoiseDbcHz), num(c.isSpectrumInverted), num(c.notchLossDb), c.isDegraded, c.origin]);

export const pickState = (s: Record<string, any>, keys: string) => Object.fromEntries(keys.split(' ').map((k) => [k, num(s[k])]));

export const STATE_KEYS = {
  omt: 'crossPolIsolation isFaulted insertionLoss effectiveRxPol effectiveTxPol',
  buc: 'isPowered isExtRefLocked frequencyError temperature currentDraw outputPower compression',
  hpa: 'isPowered isHpaEnabled gain outputPower temperature imdLevel isOverdriven outputBackoffDb',
  lnb: 'isPowered isExtRefLocked frequencyError temperature noiseTemperature gain',
  filter: 'bandwidth insertionLoss',
  agc: 'currentGain inputPower outputPower',
  gpsdo: 'isLocked warmupTimeRemaining temperature frequencyAccuracy isInHoldover holdoverError satelliteCount gnssSignalPresent',
  coupler: 'isActiveA isActiveB',
} as const;
