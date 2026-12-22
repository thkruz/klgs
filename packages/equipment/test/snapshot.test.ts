import { describe, expect, it } from 'vitest';
import { Buc, type BucInput, type BucState } from '../src/buc';
import { Gpsdo, type GpsdoInput } from '../src/gpsdo';
import { Hpa, type HpaInput } from '../src/hpa';
import { Omt } from '../src/omt';
import { randomStreams } from '../src/random';
import { SimulationClock } from '../src/clock';
import type { IfCarrier } from '../src/units';
import { bucCarriers, bucStart } from './parity-scripts';
import { fill, hpaCarriers, omtInput, SEED } from './rigs';

const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

interface Unit {
  snapshot(): { state: object; memory: object };
}

/**
 * Runs a unit into a transition, saves it through JSON, restores a copy and runs on. The result must equal a run that
 * was never saved.
 */
function roundTrip<U extends Unit>(
  build: (ctx: ConstructorParameters<typeof Gpsdo>[0], saved?: ReturnType<U['snapshot']>) => U,
  step: (unit: U) => void,
  view: (unit: U) => unknown,
  setup: (unit: U) => void,
  beforeS: number,
  afterS: number,
) {
  // The host owns the random streams, so both runs keep theirs across the restore.
  const run = (restoreAt: number | null) => {
    const clock = new SimulationClock();
    const h = { clock, ctx: { clock, random: randomStreams(SEED) } };
    let unit = build(h.ctx);
    setup(unit);
    const seen: unknown[] = [];
    for (let i = 0; i < (beforeS + afterS) * 60; i++) {
      if (i === restoreAt) unit = build(h.ctx, json(unit.snapshot()) as ReturnType<U['snapshot']>);
      h.clock.step();
      step(unit);
      if (i % 30 === 0) seen.push(json([view(unit), unit.snapshot()]));
    }
    return seen;
  };
  expect(run(beforeS * 60)).toEqual(run(null));
}

describe('snapshot and restore', () => {
  const gpsdoInput: GpsdoInput = { disturbance: null };
  const gpsdo = (ctx: ConstructorParameters<typeof Gpsdo>[0], s?: ReturnType<Gpsdo['snapshot']>) => new Gpsdo(ctx, s?.state, s?.memory);
  const step = (u: Gpsdo) => u.update(gpsdoInput);

  it('GPSDO during warm-up', () => {
    roundTrip(gpsdo, step, (u) => u.outputs, (u) => (u.setPower(false), (u.state.temperature = 40), u.setPower(true)), 100.5, 260);
  });

  it('GPSDO in holdover with a satellite acquisition pending', () => {
    roundTrip(gpsdo, step, (u) => u.outputs, (u) => (u.setGnssSwitch(false), u.setGnssSwitch(true), u.setGnssSignalPresent(false)), 2.5, 90);
  });

  it('BUC during lock acquisition, with its drift and thermal ramp', () => {
    const input: BucInput = {
      carriers: bucCarriers.map(fill) as IfCarrier[],
      cableLossDb: 1,
      reference: { isPresent: true, isWarmedUp: true, fractionalFrequencyError: 1e-11 },
    };
    roundTrip(
      (ctx, s?: ReturnType<Buc['snapshot']>) => new Buc(ctx, s?.state ?? ({ ...Buc.defaultState(), ...bucStart } as BucState), s?.memory),
      (u) => u.update(input),
      (u) => [u.outputs, u.conditions(), u.temperatureLog.trendCPerMin()],
      () => {},
      1,
      120,
    );
  });

  it('HPA on a thermal ramp', () => {
    const input: HpaInput = { carriers: hpaCarriers(2, 0), cableLossDb: 0, isBucPowered: true, isBucMuted: false, isBucLoopback: false };
    let isEnabled = false;
    roundTrip(
      (ctx, s?: ReturnType<Hpa['snapshot']>) => new Hpa(ctx, s?.state, s?.memory),
      (u) => {
        u.update(input);
        if (!isEnabled) isEnabled = u.toggleOutput() === null;
      },
      (u) => [u.outputs, u.distortion, u.conditions()],
      () => (isEnabled = false),
      20,
      40,
    );
  });

  it('OMT in antenna loopback', () => {
    const input = omtInput();
    input.antenna!.isLoopback = true;
    roundTrip(
      (ctx, s?: ReturnType<Omt['snapshot']>) => new Omt(ctx, s?.state, s?.memory),
      (u) => u.update(input),
      (u) => u.outputs,
      () => {},
      1,
      2,
    );
  });
});
