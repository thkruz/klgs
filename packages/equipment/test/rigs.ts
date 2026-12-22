// Drives the headless modules through the parity scripts.
import {
  Buc,
  type BucInput,
  type BucState,
} from '../src/buc';
import { SimulationClock } from '../src/clock';
import type { EquipmentContext } from '../src/context';
import { Gpsdo, type GpsdoInput, type GpsdoState } from '../src/gpsdo';
import { Hpa, type HpaInput } from '../src/hpa';
import { Omt, type OmtInput, type OmtState } from '../src/omt';
import { randomStreams, type SeededStream } from '../src/random';
import type { IfCarrier, RfCarrier } from '../src/units';
import { bucCarriers, bucStart, type Driver, gpsdoStart, omtRxCarriers } from './parity-scripts';

export const SEED = 1234;

export function context() {
  const clock = new SimulationClock();
  const random = randomStreams(SEED);
  const ctx: EquipmentContext = { clock, random };
  return { ctx, clock, random: random as (name: string) => SeededStream };
}

export const fill = (c: object) => ({ modulation: 'QPSK', fec: '3/4', polarization: 'H', isDegraded: false, origin: 0, ...c });

export const pick = (carriers: readonly RfCarrier[]) =>
  carriers.map((c) => [c.signalId, c.frequency, c.power, c.polarization, c.isDegraded, c.origin, c.bandwidth, c.phaseNoiseDbcHz ?? null]);

function driver(clock: SimulationClock, update: () => void, op: Driver['op'], sample: () => unknown): Driver {
  return {
    run(seconds) {
      for (let n = Math.round(seconds * 60); n > 0; n--) {
        clock.step();
        update();
      }
    },
    skip(seconds) {
      clock.step(Math.round(seconds * 60));
      update();
    },
    op,
    sample,
  };
}

export function gpsdoDriver(): Driver {
  const { ctx, clock } = context();
  const unit = new Gpsdo(ctx, { ...Gpsdo.defaultState(), ...gpsdoStart } as GpsdoState);
  const input: GpsdoInput = { disturbance: null };
  return driver(
    clock,
    () => unit.update(input),
    (name, value) => {
      if (name === 'gnssSwitch') unit.setGnssSwitch(value as boolean);
      else if (name === 'gnssSignal') unit.setGnssSignalPresent(value as boolean);
      else if (name === 'power') unit.setPower(value as boolean);
      else if (name === 'disturbance') input.disturbance = value as GpsdoInput['disturbance'];
    },
    () => ({
      state: { ...unit.state, nominalSatelliteCount: undefined },
      y: unit.outputs.fractionalFrequencyError,
      timeErrorUs: unit.outputs.timeErrorUs,
      alarms: unit.conditions().length,
    }),
  );
}

export function bucDriver(): Driver {
  const { ctx, clock } = context();
  const unit = new Buc(ctx, { ...Buc.defaultState(), ...bucStart } as BucState);
  const input: BucInput = {
    carriers: bucCarriers.map(fill) as IfCarrier[],
    cableLossDb: 0,
    reference: { isPresent: true, isWarmedUp: true, fractionalFrequencyError: 0 },
  };
  return driver(
    clock,
    () => unit.update(input),
    (name, value) => {
      const n = value as number;
      if (name === 'reference') input.reference = value as BucInput['reference'];
      else if (name === 'cableLoss') input.cableLossDb = n;
      else if (name === 'excessCurrent') unit.setExcessCurrent(n);
      else if (name === 'coolingFactor') unit.setCoolingFactor(n);
      else if (name === 'thermalOffset') unit.setThermalOffset(n);
      else if (name === 'temperature') unit.setTemperature(n);
      else if (name === 'gain') unit.setGain(n);
      else if (name === 'muted') unit.state.isMuted = value as boolean;
      else if (name === 'loopback') unit.state.isLoopback = value as boolean;
      else if (name === 'powered') unit.state.isPowered = value as boolean;
    },
    () => ({
      state: unit.state,
      out: pick(unit.outputs),
      alarms: unit.conditions().length,
      trend: unit.temperatureLog.trendCPerMin(),
      earlier: unit.temperatureLog.readingMinutesAgo(10),
    }),
  );
}

export function hpaCarriers(count: number, drive: number): RfCarrier[] {
  return Array.from({ length: count }, (_, i) =>
    fill({ signalId: `c${i}`, frequency: 6e9 + i * 7e6 + i * i * 1e6, power: -4 - i * 2 + drive, bandwidth: 5e6 }),
  ) as RfCarrier[];
}

export function hpaDriver(): Driver {
  const { ctx, clock } = context();
  const unit = new Hpa(ctx);
  const input: HpaInput = { carriers: [], cableLossDb: 0, isBucPowered: true, isBucMuted: false, isBucLoopback: false };
  let count = 0;
  let drive = 0;
  return driver(
    clock,
    () => unit.update(input),
    (name, value) => {
      const n = value as number;
      if (name === 'carriers') input.carriers = hpaCarriers((count = n), drive);
      else if (name === 'drive') input.carriers = hpaCarriers(count, (drive = n));
      else if (name === 'toggle') unit.toggleOutput();
      else if (name === 'power') unit.setPower(value as boolean);
      else if (name === 'backOff') unit.setBackOff(n);
      else if (name === 'alc') unit.setAlcEnabled(value as boolean);
      else if (name === 'type') unit.state.amplifierType = value as 'sspa';
      else if (name === 'cableLoss') input.cableLossDb = n;
      else if (name === 'bucLoopback') input.isBucLoopback = value as boolean;
      else if (name === 'bucMuted') input.isBucMuted = value as boolean;
      else if (name === 'bucPowered') input.isBucPowered = value as boolean;
    },
    () => ({
      state: unit.state,
      out: pick(unit.outputs),
      distortion: pick(unit.distortion),
      // The noise condition was a separate event in the recorded source, not one of its alarms.
      alarms: unit.conditions().filter((c) => c.code !== 'hpa.amplifying-noise').length,
    }),
  );
}

export function omtInput(): OmtInput {
  return {
    rxCarriers: omtRxCarriers.map(fill) as RfCarrier[],
    txCarriers: hpaCarriers(2, 40),
    txDistortion: hpaCarriers(1, 10),
    antenna: { polarizationDeg: 0, isLoopback: false, isLinearFeed: true, xpdDb: 30 },
    hpaToFeedLossDb: 0,
    preLnaLossDb: 0,
  };
}

export function omtDriver(): Driver {
  const { ctx, clock } = context();
  const unit = new Omt(ctx);
  const input = omtInput();
  const antenna = input.antenna!;
  return driver(
    clock,
    () => unit.update(input),
    (name, value) => {
      if (name === 'skew') antenna.polarizationDeg = value as number | null;
      else if (name === 'set') Object.assign(unit.state, value as Partial<OmtState>);
      else if (name === 'preLnaLoss') input.preLnaLossDb = value as number;
      else if (name === 'hpaToFeedLoss') input.hpaToFeedLossDb = value as number;
      else if (name === 'loopback') antenna.isLoopback = value as boolean;
      else if (name === 'linearFeed') antenna.isLinearFeed = value as boolean;
      // With no antenna the source keeps no receive carriers either.
      else if (name === 'antenna') input.antenna = null;
    },
    () => ({ state: unit.state, rx: pick(unit.outputs.rx), tx: pick(unit.outputs.tx), dist: pick(unit.outputs.txDistortion) }),
  );
}
