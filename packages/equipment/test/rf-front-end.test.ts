import { describe, expect, it, vi } from 'vitest';
import { randomStreams } from '../src/random';
import { externalNoiseDbm } from '../src/signal-path';
import { TapPoint } from '../src/tap-points';
import { reload, rfFrontEndDriver, rig, sample, toInput } from './rf-front-end-rig';
import { newWorld, rfFrontEndScript } from './rf-front-end-script';
import { rf as carrier, roundTrip } from './rx-rig';

const MODULES = ['omt', 'buc', 'hpa', 'lnb', 'filter', 'notchFilter', 'agc', 'coupler', 'gpsdo'] as const;

describe('RfFrontEnd', () => {
  it('updates each module once per step, in signal order', () => {
    const { clock, rf } = rig();
    const calls: string[] = [];
    for (const name of MODULES) {
      const module = rf[name] as { update(input?: unknown): void };
      const update = module.update.bind(module);
      vi.spyOn(module, 'update').mockImplementation((input?: unknown) => {
        calls.push(name);
        update(input);
      });
    }
    for (let step = 0; step < 3; step++) {
      clock.step();
      calls.length = 0;
      rf.update(toInput(newWorld()));
      expect(calls).toEqual(MODULES);
    }
  });

  it('gives the receive link budget worked out by hand', () => {
    const { clock, rf } = rig();
    // LNB: 55 dB gain, 0.6 dB noise figure and a noiseless mixer, so the receiver is 290 x (10^0.06 - 1) K.
    rf.lnb.state.gain = 55 as never;
    rf.lnb.state.mixerNoiseFigure = 0;
    rf.lnb.state.noiseTemperature = 290 * (10 ** 0.06 - 1);
    // AGC held at 20 dB.
    rf.agc.state.minGain = 20 as never;
    rf.agc.state.maxGain = 20 as never;

    const world = newWorld();
    world.antenna.noiseAtLnaK = 40;
    world.antenna.rxCarriers = [{ ...carrier('down', 4.1e9, -90, 5e6), polarization: 'V' } as never];
    clock.step();
    rf.update(toInput(world));

    const carrierInDbm = -90; // at the feed; the built OMT loss is part of the antenna's figure
    const lnbGainDb = 55;
    const filterLossDb = 2; // the 20 MHz filter
    const agcGainDb = 20;
    const systemK = 40 + 290 * (10 ** 0.06 - 1);
    const ktbDbm = 10 * Math.log10(1.380649e-23 * systemK * 20e6) + 30;
    const carrierAtTapDbm = carrierInDbm + lnbGainDb - filterLossDb + agcGainDb; // -17 dBm
    const noiseAtTapDbm = ktbDbm + lnbGainDb - filterLossDb + agcGainDb;
    const cnDb = carrierInDbm - ktbDbm;

    const [out] = rf.tapCarriers()[TapPoint.RX_IF];
    expect(carrierAtTapDbm).toBe(-17);
    expect(out.power).toBeCloseTo(carrierAtTapDbm, 6);
    expect(externalNoiseDbm(rf.pathState())).toBeCloseTo(noiseAtTapDbm, 6);
    expect(out.power - externalNoiseDbm(rf.pathState())).toBeCloseTo(cnDb, 6);
    // The AGC's output meter reads carrier and noise together, the noise supplied to it once.
    expect(rf.states.agc.outputPower).toBeCloseTo(10 * Math.log10(10 ** (carrierAtTapDbm / 10) + 10 ** (noiseAtTapDbm / 10)), 6);
    // Port B, 20 dB down on the receive IF.
    expect(rf.tapOutputs.b.power).toBeCloseTo(carrierAtTapDbm - 20, 6);
  });

  it('names the module on every condition', () => {
    const { clock, rf } = rig();
    rf.lnb.setPower(false);
    rf.coupler.setTapPointA(TapPoint.RX_IF);
    clock.step();
    rf.update(toInput(newWorld()));
    expect(rf.conditions()).toEqual(
      expect.arrayContaining([
        { module: 'lnb', code: 'lnb.powered-off' },
        { module: 'coupler', code: 'coupler.same-tap', tapPoint: TapPoint.RX_IF },
      ]),
    );
    for (const condition of rf.conditions()) expect(MODULES).toContain(condition.module);
  });

  it('imposes a GNSS outage from its input and lifts it again', () => {
    const { clock, rf } = rig();
    const step = (isAvailable: boolean) => {
      clock.step();
      rf.update(toInput(newWorld(), isAvailable));
    };
    step(false);
    expect(rf.gpsdo.isGnssOutage).toBe(true);
    for (let n = 0; n < 120; n++) step(false);
    expect(rf.states.gpsdo.isInHoldover).toBe(true);
    step(true);
    expect(rf.gpsdo.isGnssOutage).toBe(false);
  });

  it('continues identically from a save taken at any point of the session', () => {
    const view = (station: ReturnType<typeof rig>['rf']) =>
      roundTrip({ sample: sample(station), conditions: station.conditions(), outputs: station.tapOutputs, snapshot: station.snapshot() });
    let reloads = 0;
    const restarted = rfFrontEndDriver((before, after) => {
      reloads++;
      expect(view(after)).toEqual(view(before));
    });
    const uninterrupted = rfFrontEndScript(rfFrontEndDriver());
    expect(roundTrip(rfFrontEndScript(restarted))).toEqual(roundTrip(uninterrupted));
    expect(reloads).toBeGreaterThan(100);
  });

  it('holds every module in its snapshot', () => {
    const { clock, rf } = rig();
    clock.step();
    rf.update(toInput(newWorld()));
    const snapshot = rf.snapshot();
    for (const name of MODULES) expect(snapshot[name]).toEqual(rf[name].snapshot());
    const restored = reload({ clock, random: randomStreams(1234), rf }).rf;
    expect(restored.snapshot()).toEqual(roundTrip(snapshot));
  });
});

describe('random stream registry', () => {
  it('goes back to saved positions, in place', () => {
    const streams = randomStreams(9);
    const held = streams('a');
    held.gaussian();
    const saved = roundTrip(streams.snapshot());
    const after = [held.gaussian(), held.next(), streams('b').next()];
    streams.restore(saved);
    expect([held.gaussian(), held.next(), streams('b').next()]).toEqual(after);
  });
});
