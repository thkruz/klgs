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
      const module = rf[name] as { update(input?: unknown): unknown };
      const update = module.update.bind(module);
      vi.spyOn(module, 'update').mockImplementation((input?: unknown) => {
        calls.push(name);
        return update(input);
      });
    }
    for (let step = 0; step < 3; step++) {
      clock.step();
      calls.length = 0;
      rf.update(toInput(newWorld()));
      expect(calls).toEqual(['buc', 'hpa', 'omt', 'lnb', 'filter', 'notchFilter', 'agc', 'coupler', 'gpsdo']);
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

  it('gives noise ahead of the AGC every loss after the LNB that the carriers pay', () => {
    const measure = ({ rxIf = 0, postLna = 0, carrierDbm = -90, notch = false } = {}) => {
      const { clock, rf } = rig();
      rf.lnb.state.gain = 55 as never;
      rf.lnb.state.noiseTemperature = receiverK;
      rf.agc.state.minGain = 20 as never;
      rf.agc.state.maxGain = 20 as never;
      rf.cables = { rxIf };
      // IF 1980 MHz; the notch sits beside the carrier, inside the 20 MHz noise band.
      if (notch) rf.notchFilter.setNotch(0, { centerFrequency: 1987 as never, bandwidth: 4 as never, depth: 40 as never, enabled: true });
      const world = newWorld();
      world.antenna.noiseAtLnaK = 40;
      world.antenna.rxCarriers = [{ ...carrier('down', 4.1e9, carrierDbm, 5e6), polarization: 'V' } as never];
      const input = toInput(world);
      input.plant.postLnaLossDb = postLna;
      clock.step();
      rf.update(input);
      const noise = externalNoiseDbm(rf.pathState());
      const [out] = rf.tapCarriers()[TapPoint.RX_IF];
      return { noise, cn: out.power - noise, compression: rf.lnb.compressionDb };
    };
    // LNA 0.6 dB, then the 16 dB mixer behind the 40 dB front end: the second stage adds 1.1 K.
    const receiverK = 290 * (10 ** 0.06 - 1) + (290 * (10 ** 1.6 - 1)) / 10 ** 4;
    const cnDb = -90 - (10 * Math.log10(1.380649e-23 * (40 + receiverK) * 20e6) + 30);

    const clean = measure();
    expect(clean.cn).toBeCloseTo(cnDb, 6);
    expect(measure({ rxIf: 10 }).cn).toBeCloseTo(cnDb, 6);
    expect(measure({ postLna: 6 }).cn).toBeCloseTo(cnDb, 6);
    expect(measure({ rxIf: 10 }).noise).toBeCloseTo(clean.noise - 10, 6);

    const driven = measure({ carrierDbm: -50 });
    expect(driven.compression).toBeGreaterThan(0.05);
    expect(driven.noise).toBeCloseTo(clean.noise - driven.compression, 6);

    expect(clean.noise - measure({ notch: true }).noise).toBeGreaterThan(0.5);
  });

  it('gives the AGC no noise and no carriers from an LNB without its supply', () => {
    const { clock, rf } = rig();
    rf.lnb.state.gain = 55 as never;
    const world = newWorld();
    world.antenna.rxCarriers = [{ ...carrier('down', 4.1e9, -90, 5e6), polarization: 'V' } as never];
    const input = toInput(world);
    input.plant.isLnbSupplyPowered = false;
    clock.step();
    rf.update(input);
    expect(rf.lnb.state.isPowered).toBe(true);
    expect(rf.tapCarriers()[TapPoint.RX_IF]).toEqual([]);
    expect(rf.states.agc.inputPower).toBe(-120); // the detector floor
    expect(rf.agc.status()).toBe('no-input');
    expect(externalNoiseDbm(rf.pathState())).toBe(-Infinity);
  });

  it("puts this step's HPA output on the transmit port", () => {
    const { clock, rf } = rig();
    const world = newWorld();
    world.txCarriers = [{ ...carrier('up', 300e6, -20, 2e6) } as never];
    rf.hpa.setPower(true);
    rf.hpa.toggleOutput();
    clock.step();
    rf.update(toInput(world));
    expect(rf.hpa.outputs).toHaveLength(1);
    expect(rf.omt.outputs.tx.map((c) => c.power)).toEqual([rf.hpa.outputs[0].power - rf.omt.state.insertionLoss]);

    world.txCarriers = [];
    clock.step();
    rf.update(toInput(world));
    expect(rf.omt.outputs.tx).toEqual([]);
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

  it('keeps the converters locked to the 10 MHz through holdover', () => {
    const { clock, rf } = rig();
    const run = (seconds: number, isAvailable: boolean) => {
      for (let n = seconds * 60; n > 0; n--) {
        clock.step();
        rf.update(toInput(newWorld(), isAvailable));
      }
    };
    run(10, true);
    expect([rf.states.lnb.isExtRefLocked, rf.states.buc.isExtRefLocked]).toEqual([true, true]);
    run(10, false);
    expect(rf.states.gpsdo).toMatchObject({ isLocked: false, isInHoldover: true });
    expect([rf.states.lnb.isExtRefLocked, rf.states.buc.isExtRefLocked]).toEqual([true, true]);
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
