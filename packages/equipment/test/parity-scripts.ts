// The scripted sessions behind the parity fixtures. A driver wraps one implementation; the script must not depend on which.

export interface Driver {
  /** Advances whole 1/60 s steps, one update after each. */
  run(seconds: number): void;
  /** Jumps run time with a single update at the end. */
  skip(seconds: number): void;
  op(name: string, value?: unknown): void;
  sample(): unknown;
}

type Script = (d: Driver) => unknown[];

const script = (steps: (d: Driver, take: () => void, runAndTake: (every: number, times: number) => void) => void): Script => (d) => {
  const samples: unknown[] = [];
  const take = () => void samples.push(d.sample());
  steps(d, take, (every, times) => {
    for (let i = 0; i < times; i++) {
      d.run(every);
      take();
    }
  });
  return samples;
};

export const gpsdoStart = { isPowered: true, isLocked: false, warmupTimeRemaining: 200, temperature: 40, satelliteCount: 0 };

export const gpsdoScript = script((d, take, watch) => {
  watch(0.5, 4);
  d.skip(150);
  take();
  watch(10, 8);
  d.skip(400);
  take();
  d.op('gnssSwitch', false);
  watch(7.3, 3);
  d.skip(3600);
  take();
  d.op('gnssSwitch', true);
  watch(2.4, 3);
  d.op('gnssSignal', false);
  watch(3.1, 3);
  d.op('gnssSwitch', false);
  d.op('gnssSwitch', true);
  watch(6, 2);
  d.op('gnssSignal', true);
  watch(1.5, 2);
  d.op('disturbance', { timeOffsetUs: 25, fractionalFrequencyError: 4e-9 });
  watch(30, 3);
  d.op('disturbance', null);
  d.op('power', false);
  watch(20, 2);
  d.op('power', true);
  watch(5, 3);
  d.skip(900);
  take();
  watch(30, 3);
});

export const bucStart = { isExtRefLocked: false, gain: 52, saturationPower: 40, loFrequency: 7375 };

export const bucCarriers = [
  { signalId: 'a', frequency: 1.2e9, power: -12, bandwidth: 5e6 },
  { signalId: 'b', frequency: 1.3e9, power: -18, bandwidth: 2e6 },
  { signalId: 'out', frequency: 2.4e9, power: -20, bandwidth: 1e6 },
];

export const bucScript = script((d, take, watch) => {
  d.op('reference', { isPresent: true, isWarmedUp: false, fractionalFrequencyError: 0 });
  watch(0.25, 4);
  watch(5, 3);
  d.skip(1800);
  take();
  d.op('reference', { isPresent: true, isWarmedUp: true, fractionalFrequencyError: 3e-10 });
  watch(1, 3);
  d.op('reference', { isPresent: false, isWarmedUp: false, fractionalFrequencyError: 0 });
  watch(20, 3);
  d.op('reference', { isPresent: true, isWarmedUp: true, fractionalFrequencyError: -2e-12 });
  watch(1.7, 4);
  d.op('excessCurrent', 2);
  watch(1, 2);
  d.op('coolingFactor', 2);
  watch(60, 4);
  d.op('muted', true);
  watch(30, 3);
  d.op('muted', false);
  d.op('temperature', 72);
  watch(10, 3);
  d.op('thermalOffset', 8);
  d.op('gain', 30);
  d.op('loopback', true);
  watch(45, 3);
  d.op('cableLoss', 3);
  d.op('powered', false);
  watch(90, 3);
  d.op('powered', true);
  watch(1.6, 4);
});

export const hpaScript = script((d, take, watch) => {
  d.op('carriers', 1);
  watch(1, 2);
  d.op('toggle');
  watch(20, 3);
  for (const backOff of [6, 3, 0, 40, 10]) {
    d.op('backOff', backOff);
    watch(15, 2);
  }
  d.op('carriers', 3);
  watch(10, 2);
  d.op('alc', false);
  watch(10, 2);
  d.op('drive', 8);
  watch(60, 3);
  d.op('drive', -30);
  d.op('alc', true);
  watch(5, 2);
  d.op('drive', 0);
  d.op('type', 'sspa');
  watch(120, 3);
  d.op('cableLoss', 2);
  d.op('carriers', 0);
  watch(30, 2);
  d.op('carriers', 6);
  d.op('bucLoopback', true);
  watch(5, 1);
  d.op('bucLoopback', false);
  d.op('bucMuted', true);
  watch(5, 1);
  d.op('bucPowered', false);
  watch(5, 2);
  d.op('toggle');
  d.op('power', true);
  take();
});

export const omtRxCarriers = [
  { signalId: 'v', frequency: 4e9, power: -90, polarization: 'V' },
  { signalId: 'h', frequency: 4.01e9, power: -92, polarization: 'H', rotation: 12 },
  { signalId: 'r', frequency: 4.02e9, power: -95, polarization: 'RHCP' },
  { signalId: 'n', frequency: 4.03e9, power: -97, polarization: null },
];

export const omtScript = script((d, take, watch) => {
  watch(0.1, 1);
  for (const skew of [10, 15, 40, 80, 90, 100, 135, 170, -5, null]) {
    d.op('skew', skew);
    watch(0.1, 1);
  }
  d.op('skew', 33);
  d.op('set', { txPolarization: 'V' });
  watch(0.1, 1);
  d.op('skew', 0);
  watch(0.1, 1);
  d.op('set', { txPolarization: 'H', insertionLoss: 3 });
  d.op('preLnaLoss', 0.7);
  d.op('hpaToFeedLoss', 1.2);
  watch(0.1, 1);
  d.op('set', { crossPolIsolation: 12 });
  watch(0.1, 1);
  d.op('loopback', true);
  watch(0.1, 3);
  d.op('loopback', false);
  d.op('set', { rxPolarization: 'RHCP', txPolarization: 'LHCP' });
  watch(0.1, 1);
  d.op('set', { rxPolarization: 'V', txPolarization: 'H', crossPolIsolation: 40 });
  d.op('linearFeed', false);
  watch(0.1, 1);
  d.op('antenna', false);
  take();
});
