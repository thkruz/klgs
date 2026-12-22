import { SimulationClock } from '../src/clock';
import { randomStreams } from '../src/random';
import { SignalOrigin } from '../src/signal-origin';
import type { IfCarrier, RfCarrier } from '../src/units';

export function context(seed = 1234) {
  const clock = new SimulationClock();
  return { clock, random: randomStreams(seed) };
}

export const rf = (signalId: string, frequency: number, power: number, bandwidth = 1e6): RfCarrier =>
  ({ signalId, frequency, power, bandwidth, polarization: 'H', modulation: 'QPSK', fec: '3/4', isDegraded: false, origin: SignalOrigin.OMT_RX }) as RfCarrier;

export const ifCarrier = (signalId: string, frequency: number, power: number, bandwidth = 1e6): IfCarrier =>
  ({ ...rf(signalId, frequency, power, bandwidth), origin: SignalOrigin.LOW_NOISE_BLOCK }) as unknown as IfCarrier;

/** A carrier in the fields the fixtures record. */
export const summary = (c: RfCarrier | IfCarrier) => ({
  id: c.signalId,
  f: c.frequency,
  p: c.power,
  bw: c.bandwidth,
  obw: c.occupiedBandwidth,
  pn: c.phaseNoiseDbcHz,
  inv: (c as IfCarrier).isSpectrumInverted,
  notch: c.notchLossDb,
  origin: c.origin,
});

/** Through JSON, as a save goes: drops undefined and copies. */
export const roundTrip = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
