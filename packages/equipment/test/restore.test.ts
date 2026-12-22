import { describe, expect, it } from 'vitest';
import { Agc } from '../src/agc';
import { Buc } from '../src/buc';
import { Coupler } from '../src/coupler';
import { Gpsdo } from '../src/gpsdo';
import { Hpa } from '../src/hpa';
import { IfFilter } from '../src/if-filter';
import { Lnb } from '../src/lnb';
import { NotchFilter } from '../src/notch-filter';
import { Omt } from '../src/omt';
import { SimulationClock } from '../src/clock';
import { randomStreams } from '../src/random';
import { RfFrontEnd, type RfFrontEndSnapshot } from '../src/rf-front-end';
import { command, rig, sample, toInput } from './rf-front-end-rig';
import { newWorld } from './rf-front-end-script';
import { context } from './rigs';
import { rf as carrier } from './rx-rig';

const MODULES = ['omt', 'buc', 'hpa', 'lnb', 'filter', 'notchFilter', 'agc', 'coupler', 'gpsdo'] as const;

const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

type Station = ReturnType<typeof rig>;

function run({ clock, rf }: Station, seconds: number): void {
  const world = newWorld();
  world.antenna.rxCarriers = [{ ...carrier('down', 4.1e9, -90, 5e6), polarization: 'V' } as never];
  const input = toInput(world);
  for (let i = 0; i < seconds * 60; i++) {
    clock.step();
    rf.update(input);
  }
}

/** A station part way through a BUC and LNB pull-in, so that memory matters. */
function station(): Station {
  const s = rig();
  command(s.rf, 'lnbPower', false);
  command(s.rf, 'lnbPower', true);
  command(s.rf, 'bucUnlock');
  run(s, 1);
  return s;
}

function disturb(s: Station): void {
  command(s.rf, 'lnbGain', 40);
  command(s.rf, 'gpsdoPower', false);
  command(s.rf, 'filterBandwidth', 3);
  s.rf.buc.state.spuriousOutputs.length = 0;
  run(s, 3);
}

const outputs = (rf: RfFrontEnd) => ({ taps: rf.tapCarriers(), ifFilter: rf.filter.outputs, lnb: rf.lnb.outputs, sample: sample(rf) });

const withoutMemory = (saved: RfFrontEndSnapshot) => ({
  cables: saved.cables,
  ...(Object.fromEntries(MODULES.map((m) => [m, { state: saved[m].state }])) as Pick<RfFrontEndSnapshot, (typeof MODULES)[number]>),
});

describe('RfFrontEnd.restore', () => {
  it('puts a snapshot back into the same objects and runs on like a station built from it', () => {
    const s = station();
    const saved = json(s.rf.snapshot());
    const savedRandom = s.random.snapshot();
    const held = MODULES.map((m) => [s.rf[m], s.rf[m].state]);
    disturb(s);

    const built = rig(1234, saved);
    built.clock.step(Math.round((s.clock.runMs() * 60) / 1000));
    s.rf.restore(saved);
    built.random.restore(savedRandom);
    s.random.restore(savedRandom);

    MODULES.forEach((m, i) => {
      expect(s.rf[m]).toBe(held[i][0]);
      expect(s.rf[m].state).toBe(held[i][1]);
    });
    expect(s.rf.snapshot()).toEqual(built.rf.snapshot());
    run(s, 8);
    run(built, 8);
    expect(json(s.rf.snapshot())).toEqual(json(built.rf.snapshot()));
  });

  it('keeps the outputs when the restored values equal the current ones', () => {
    const s = station();
    run(s, 8);
    const before = json(outputs(s.rf));
    expect(s.rf.lnb.outputs.length).toBeGreaterThan(0);
    const saved = json(s.rf.snapshot());

    s.rf.restore(saved);
    expect(json(outputs(s.rf))).toEqual(before);
    s.rf.restore({ ...saved, links: null });
    expect(json(outputs(s.rf))).toEqual(before);
    // Without memory the OMT is a new unit, so only what is on the lines is compared.
    s.rf.restore(withoutMemory(saved));
    expect(json(outputs(s.rf).taps)).toEqual(before.taps);
    expect(json([s.rf.lnb.outputs, s.rf.filter.outputs])).toEqual([before.lnb, before.ifFilter]);
  });

  it('does not keep a reference to what it was given', () => {
    const s = station();
    const saved = s.rf.snapshot();
    const copy = structuredClone(saved);
    s.rf.restore(saved);
    disturb(s);
    expect(saved).toEqual(copy);
  });

  it('starts from the settings where memory is missing', () => {
    const s = station();
    const saved = json(s.rf.snapshot());
    disturb(s);
    // Built at the same time as the restore, so that timers started from the settings fall due together.
    const clock = new SimulationClock();
    clock.step(Math.round((s.clock.runMs() * 60) / 1000));
    const other = randomStreams(1234);
    other.restore(s.random.snapshot());
    const built = { rf: new RfFrontEnd({ clock, random: other }, withoutMemory(saved) as RfFrontEndSnapshot) };
    const random = s.random.snapshot();
    s.rf.restore(withoutMemory(saved));
    s.random.restore(random);
    for (const m of MODULES) {
      // A new OMT draws its isolation, so two of them differ by their place in the stream.
      if (m !== 'omt') expect(s.rf[m].snapshot()).toEqual(built.rf[m].snapshot());
    }
  });
});

describe('device restore', () => {
  const { ctx } = context();
  const devices = {
    agc: () => new Agc(ctx.clock),
    buc: () => new Buc(ctx),
    coupler: () => new Coupler(),
    gpsdo: () => new Gpsdo(ctx),
    hpa: () => new Hpa(ctx),
    ifFilter: () => new IfFilter(ctx),
    lnb: () => new Lnb(ctx),
    notchFilter: () => new NotchFilter(ctx),
    omt: () => new Omt(ctx),
  };

  it.each(Object.entries(devices))('%s: puts its snapshot back into the same state object', (_name, build) => {
    const device = build() as unknown as { state: Record<string, unknown>; snapshot(): { state: object; memory: object }; restore(s: unknown): void };
    const saved = json(device.snapshot());
    const held = device.state;
    for (const [key, value] of Object.entries(held)) if (typeof value === 'number') held[key] = value + 1;
    held.stray = true;
    device.restore(saved);
    expect(device.state).toBe(held);
    expect(json(device.snapshot())).toEqual(saved);
  });
});
