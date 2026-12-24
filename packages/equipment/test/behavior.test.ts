import { describe, expect, it } from 'vitest';
import { Buc, type BucInput, type BucState } from '../src/buc';
import { Gpsdo, type GpsdoState } from '../src/gpsdo';
import { Hpa, type HpaInput, type HpaState } from '../src/hpa';
import { Omt } from '../src/omt';
import { ReferenceLock } from '../src/reference-lock';
import type { IfCarrier, RfCarrier } from '../src/units';
import { context, fill, hpaCarriers, omtInput } from './rigs';

const codes = (unit: { conditions(): { code: string }[] }) => unit.conditions().map((c) => c.code);

function gpsdo(state: Partial<GpsdoState> = {}) {
  const host = context();
  const unit = new Gpsdo(host.ctx, { ...Gpsdo.defaultState(), ...state });
  const run = (seconds: number) => {
    for (let n = Math.round(seconds * 60); n > 0; n--) {
      host.clock.step();
      unit.update({ disturbance: null });
    }
  };
  return { ...host, unit, run };
}

describe('Gpsdo', () => {
  it('cancels a pending GNSS acquisition on power off or switch off', () => {
    for (const off of [(u: Gpsdo) => u.setPower(false), (u: Gpsdo) => u.setGnssSwitch(false)]) {
      const { unit, run } = gpsdo();
      unit.setGnssSwitch(true);
      run(1);
      off(unit);
      expect(unit.state.isGnssAcquiringLock).toBe(false);
      run(10);
      expect(unit.state.gnssSignalPresent).toBe(false);
      expect(unit.state.satelliteCount).toBe(0);
    }
  });

  it('starts a new GNSS acquisition on power on with the switch up', () => {
    const { unit, run } = gpsdo();
    unit.setPower(false);
    unit.setPower(true);
    expect(unit.state.isGnssAcquiringLock).toBe(true);
    run(6);
    expect(unit.state.gnssSignalPresent).toBe(true);
    expect(unit.state.satelliteCount).toBeGreaterThan(0);
  });

  it('warms up from cold, then locks', () => {
    const { unit, run } = gpsdo({ isLocked: false, warmupTimeRemaining: 3, temperature: 40 });
    run(2);
    expect(unit.referenceCondition()).toBe('free-run');
    run(3);
    expect(unit.referenceCondition()).toBe('locked');
    expect(Math.abs(unit.outputs.fractionalFrequencyError)).toBeLessThanOrEqual(2e-12);
  });

  it('accumulates 1.67 us of time error per hour of holdover', () => {
    const { unit, run, clock } = gpsdo();
    unit.setGnssSignalPresent(false);
    clock.step(3600 * 60);
    run(1);
    expect(unit.state.holdoverError).toBeCloseTo(1.67, 2);
    expect(codes(unit)).toEqual(['gpsdo.not-locked', 'gpsdo.gnss-lost', 'gpsdo.holdover']);
  });

  it('reaches the same holdover and satellite state across a time skip as by stepping', () => {
    const results = [true, false].map((isSkip) => {
      const { unit, run, clock } = gpsdo();
      unit.setGnssSwitch(false);
      if (isSkip) clock.step(599 * 60);
      else run(599);
      run(1);
      return { ...unit.snapshot().state, temperature: 0 };
    });
    expect(results[0]).toEqual(results[1]);
  });

  it('carries a spoofed offset and frequency error while locked', () => {
    const { unit, clock } = gpsdo();
    clock.step();
    unit.update({ disturbance: { timeOffsetUs: 2, fractionalFrequencyError: 1e-8 } });
    expect(unit.outputs.timeErrorUs).toBe(2);
    expect(unit.outputs.fractionalFrequencyError).toBeCloseTo(1e-8, 11);
    expect(unit.state.utcAccuracy).toBeCloseTo(2030, 6);
  });

  it('is silent and quiet when off', () => {
    const { unit, run } = gpsdo();
    unit.setPower(false);
    run(1);
    expect(unit.outputs).toMatchObject({ isPresent: false, condition: 'off', fractionalFrequencyError: 0 });
    expect(unit.conditions()).toEqual([]);
  });
});

describe('Gpsdo holdover', () => {
  const losses: [string, (u: Gpsdo) => void][] = [
    ['the GNSS signal drops', (u) => u.setGnssSignalPresent(false)],
    ['the GNSS switch goes down', (u) => u.setGnssSwitch(false)],
  ];

  it.each(losses)('is not locked or stable when %s', (_, lose) => {
    const { unit, run } = gpsdo();
    run(20);
    lose(unit);
    run(20);
    expect(unit.state).toMatchObject({ isLocked: false, isInHoldover: true, lockDuration: 0 });
    expect(unit.outputs).toMatchObject({ isStable: false, condition: 'holdover' });
    expect(codes(unit)).toEqual(['gpsdo.not-locked', 'gpsdo.gnss-lost', 'gpsdo.holdover']);
  });

  it('keeps counting operating hours through a signal outage', () => {
    const { unit, run } = gpsdo();
    unit.setGnssSignalPresent(false);
    run(3600);
    expect(unit.state.operatingHours).toBeCloseTo(7, 2);
    expect(unit.state.satelliteCount).toBe(0);
  });

  it.each([true, false])('loads a save that was locked and in holdover at once (with timers: %s)', (hasMemory) => {
    const { ctx, clock } = context();
    const source = new Gpsdo(ctx);
    source.setGnssSignalPresent(false);
    const { memory } = source.snapshot();
    delete memory.holdsOperatingHours;
    const state = { ...source.state, isLocked: true, lockDuration: 40 };
    const unit = new Gpsdo(ctx, state, hasMemory ? memory : undefined);
    const restored = new Gpsdo(ctx);
    restored.restore({ state, memory: hasMemory ? memory : undefined });
    for (const u of [unit, restored]) expect(u.state).toMatchObject({ isLocked: false, lockDuration: 0, isInHoldover: true });
    for (let n = 0; n < 600 * 60; n++) {
      clock.step();
      unit.update({ disturbance: null });
    }
    expect(unit.state.holdoverDuration).toBe(600);
    expect(unit.state.operatingHours).toBeCloseTo(6 + 600 / 3600, 2);
    expect(unit.referenceCondition()).toBe('holdover');
  });

  it('does not enter holdover from an outage before the first lock', () => {
    const { unit, run } = gpsdo({ isLocked: false, warmupTimeRemaining: 3, temperature: 40 });
    unit.setGnssSignalPresent(false);
    run(10);
    expect(unit.state).toMatchObject({ isLocked: false, isInHoldover: false, holdoverDuration: 0, holdoverError: 0 });
  });

  it('keeps the holdover through switch moves and repeated calls during an outage', () => {
    const { unit, run } = gpsdo();
    unit.setGnssSignalPresent(false);
    run(100);
    for (const move of [false, false, true, true]) {
      unit.setGnssSwitch(move);
      unit.setGnssSignalPresent(false);
      run(10);
      expect(unit.state.isInHoldover).toBe(true);
    }
    expect(unit.state.holdoverDuration).toBe(140);
    expect(unit.state.holdoverError).toBeCloseTo((140 * 1.67) / 3600, 9);
    unit.setGnssSignalPresent(true);
    expect(unit.state).toMatchObject({ isLocked: true, isInHoldover: false, holdoverError: 0 });
  });

  it.each(losses)('counts a new holdover from zero after %s again', (_, lose) => {
    const { unit, run } = gpsdo({ agingRate: 1 });
    lose(unit);
    run(1000);
    const first = unit.state.holdoverError;
    unit.setGnssSignalPresent(true);
    unit.setGnssSwitch(true);
    run(10);
    expect(unit.state.isLocked).toBe(true);
    expect(unit.state.holdoverDuration).toBeGreaterThanOrEqual(1000);
    lose(unit);
    expect(unit.state).toMatchObject({ holdoverDuration: 0, holdoverError: 0 });
    run(1000);
    expect(unit.state.holdoverDuration).toBe(1000);
    expect(unit.state.holdoverError).toBeCloseTo(first, 9);
  });

  it('integrates the signed frequency error and judges the limit by magnitude', () => {
    const { unit, run, clock } = gpsdo({ agingRate: -10 });
    unit.setGnssSignalPresent(false);
    clock.step(36000 * 60);
    run(1);
    expect(unit.state.holdoverError).toBeLessThan(-30);
    expect(unit.outputs.timeErrorUs).toBe(unit.state.holdoverError);
    expect(unit.conditions()).toContainEqual({ code: 'gpsdo.holdover-near-limit', errorUs: unit.state.holdoverError });
  });
});

describe('ReferenceLock', () => {
  it('locks 2 to 5 s after power and reference are both present, and drops with either', () => {
    const { ctx, clock } = context();
    const lock = new ReferenceLock(ctx);
    let isLocked = false;
    const update = (isReferencePresent: boolean) => (isLocked = lock.update({ isPowered: true, isReferencePresent, isLocked }));
    update(true);
    const due = lock.snapshot().lockDueMs!;
    expect(due).toBeGreaterThanOrEqual(2000);
    expect(due).toBeLessThanOrEqual(5000);
    clock.step(Math.ceil((due / 1000) * 60));
    expect(update(true)).toBe(true);
    expect(update(false)).toBe(false);
    update(true);
    expect(lock.isAcquiring).toBe(true);
    update(false);
    expect(lock.isAcquiring).toBe(false);
  });
});

function buc(state: Partial<BucState> = {}, carriers: object[] = [{ signalId: 'a', frequency: 1.2e9, power: -20, bandwidth: 1e6 }]) {
  const host = context();
  const unit = new Buc(host.ctx, { ...Buc.defaultState(), loFrequency: 7375 as BucState['loFrequency'], gain: 40 as BucState['gain'], saturationPower: 40 as BucState['saturationPower'], ...state });
  const input: BucInput = {
    carriers: carriers.map(fill) as IfCarrier[],
    cableLossDb: 0,
    reference: { isPresent: true, isWarmedUp: true, fractionalFrequencyError: 0 },
  };
  host.clock.step();
  unit.update(input);
  return { ...host, unit, input };
}

describe('Buc', () => {
  it('converts to the sideband in the output filter and applies the gain', () => {
    const { unit } = buc();
    expect(unit.outputs[0].frequency).toBe(6.175e9);
    expect(unit.outputs[0].power).toBeCloseTo(20, 1);
    expect(unit.injectionMode()).toBe('high');
  });

  it('marks a high-side output as spectrum inverted, and a low-side one not', () => {
    expect(buc().unit.outputs[0].isSpectrumInverted).toBe(true);
    // A second inversion cancels the first.
    expect(buc({}, [{ signalId: 'a', frequency: 1.2e9, power: -20, bandwidth: 1e6, isSpectrumInverted: true }]).unit.outputs[0].isSpectrumInverted).toBe(false);
    const low = buc({ loFrequency: 4900 as BucState['loFrequency'] });
    expect(low.unit.injectionMode()).toBe('low');
    expect(low.unit.outputs[0].isSpectrumInverted).toBeUndefined();
  });

  it('compresses by 1 dB at P1dB', () => {
    // Input whose linear output would be 1 dB over P1dB.
    const { unit } = buc({}, [{ signalId: 'a', frequency: 1.2e9, power: 1, bandwidth: 1e6 }]);
    expect(unit.state.compression).toBeCloseTo(1, 2);
    expect(unit.state.outputPower).toBeCloseTo(40, 2);
    expect(codes(unit)).toContain('buc.near-saturation');
  });

  it('puts the reference error on the LO when locked and drifts without the reference', () => {
    const { unit, input, clock } = buc();
    input.reference.fractionalFrequencyError = 1e-9;
    unit.update(input);
    expect(unit.state.frequencyError).toBeCloseTo(7.375, 9);
    input.reference.isPresent = false;
    clock.step(60);
    unit.update(input);
    expect(unit.state.isExtRefLocked).toBe(false);
    expect(unit.state.phaseNoise).toBe(-75);
    expect(Math.abs(unit.state.frequencyError)).toBeGreaterThan(100);
  });

  it('emits nothing when off and next to nothing when muted', () => {
    const { unit, input } = buc();
    unit.state.isMuted = true;
    unit.update(input);
    expect(unit.outputs[0].power).toBe(-190);
    unit.state.isPowered = false;
    unit.update(input);
    expect(unit.outputs).toEqual([]);
    expect(unit.conditions()).toEqual([]);
  });

  it('reports a gain change once', () => {
    const { unit } = buc();
    expect(unit.setGain(30)).toEqual({ code: 'buc.gain-set', gainDb: 30, previousGainDb: 40 });
    expect(unit.setGain(30)).toBeNull();
  });
});

function hpa(state: Partial<HpaState> = {}, count = 1) {
  const host = context();
  const unit = new Hpa(host.ctx, { ...Hpa.defaultState(), isHpaEnabled: true, isHpaSwitchEnabled: true, ...state });
  const input: HpaInput = { carriers: hpaCarriers(count, 0), cableLossDb: 0, isBucPowered: true, isBucMuted: false, isBucLoopback: false };
  host.clock.step();
  unit.update(input);
  return { ...host, unit, input };
}

describe('Hpa', () => {
  it('holds P1dB minus back-off with ALC, and input plus gain is output', () => {
    const { unit } = hpa({ backOff: 6 });
    expect(unit.state.outputPower).toBeCloseTo(unit.p1db - 6, 6);
    expect(unit.state.inputPower! + unit.state.gain).toBeCloseTo(unit.state.outputPower, 6);
  });

  it('raises intermodulation as back-off falls and flags overdrive', () => {
    const near = hpa({ backOff: 0 }, 2).unit;
    const far = hpa({ backOff: 10 }, 2).unit;
    expect(near.state.imdLevel).toBeGreaterThan(far.state.imdLevel);
    expect(near.state.isOverdriven).toBe(true);
    expect(codes(near)).toContain('hpa.overdrive');
    expect(far.distortion).toHaveLength(2);
    expect(far.distortion.every((d) => d.isDistortion)).toBe(true);
  });

  it('gives one carrier two regrowth shoulders, apart from the carriers', () => {
    const { unit } = hpa();
    expect(unit.outputs).toHaveLength(1);
    expect(unit.distortion.map((d) => d.signalId)).toEqual(['c0:regrowth-lo', 'c0:regrowth-hi']);
  });

  it('warns of noise amplification behind a muted BUC and drops power with the BUC', () => {
    const { unit, input } = hpa();
    input.isBucMuted = true;
    unit.update(input);
    expect(unit.conditions()).toContainEqual({ code: 'hpa.amplifying-noise', isBucMuted: true, isBucOff: false });
    input.isBucPowered = false;
    unit.update(input);
    expect(unit.state.isPowered).toBe(false);
    expect(unit.outputs).toEqual([]);
    expect(unit.setPower(true)).toBeNull();
    expect(unit.toggleOutput()).toEqual({ code: 'hpa.enable-blocked-unpowered' });
  });

  it('heats toward its equilibrium with a 120 s time constant', () => {
    const { unit, input, clock } = hpa({ isHpaEnabled: false });
    expect(unit.state.temperature).toBeLessThan(30);
    unit.toggleOutput();
    const start = unit.state.temperature;
    const target = unit.equilibriumTemperatureC();
    clock.step(120 * 60);
    unit.update(input);
    expect((unit.state.temperature - start) / (target - start)).toBeCloseTo(1 - Math.exp(-1), 3);
  });
});

describe('Omt', () => {
  const rxAt = (id: string, unit: Omt) => unit.outputs.rx.find((c: RfCarrier) => c.signalId === id)!;

  it('passes the co-polarized carrier and isolates the other one', () => {
    const unit = new Omt(context().ctx);
    unit.update(omtInput());
    expect(rxAt('v', unit).power).toBeCloseTo(-90, 1);
    expect(rxAt('h', unit).power).toBeLessThan(-92 - 10);
    expect(rxAt('h', unit).isDegraded).toBe(true);
    expect(rxAt('r', unit).power).toBeCloseTo(-95 - unit.state.crossPolIsolation, 9);
  });

  it('lets rain lower the isolation of a carrier, and only of that one', () => {
    const unit = new Omt(context().ctx), input = omtInput();
    unit.update(input);
    const h = rxAt('h', unit).power, v = rxAt('v', unit).power;
    const share = (xpdDb: number) => 10 ** (-xpdDb / 10);
    // Feed angle 0 and the carrier along the other port: all that arrives is leakage.
    const sig = { polarization: 'H' as const, rotation: 0 };
    expect(unit.rxLinearCoupling({ ...sig, rainXpdDb: 15 })).toBeCloseTo(share(30) + share(unit.state.crossPolIsolation) + share(15), 12);
    input.rxCarriers = input.rxCarriers.map((c) => (c.signalId === 'h' ? { ...c, rainXpdDb: 10 } : c));
    unit.update(input);
    expect(rxAt('h', unit).power).toBeGreaterThan(h);
    expect(rxAt('v', unit).power).toBe(v);
  });

  it('charges excess receive loss above the built value and all of the transmit loss', () => {
    const unit = new Omt(context().ctx);
    const input = omtInput();
    unit.update(input);
    const before = rxAt('v', unit).power;
    unit.state.insertionLoss = 2.5 as Omt['state']['insertionLoss'];
    input.hpaToFeedLossDb = 1;
    unit.update(input);
    expect(rxAt('v', unit).power).toBeCloseTo(before - 2, 9);
    expect(unit.outputs.tx[0].power).toBeCloseTo(input.txCarriers[0].power - 3.5, 9);
    expect(unit.outputs.tx[0].polarization).toBe('H');
  });

  it('keeps its built isolation and faults below 20 dB or with no antenna', () => {
    const unit = new Omt(context().ctx);
    const built = unit.state.crossPolIsolation;
    const input = omtInput();
    unit.state.crossPolIsolation = 12;
    unit.update(input);
    expect(unit.state.isFaulted).toBe(true);
    unit.state.crossPolIsolation = 60;
    unit.update(input);
    expect(unit.state.crossPolIsolation).toBe(built);
    input.antenna = null;
    unit.update(input);
    expect(unit.state.isFaulted).toBe(true);
    expect(unit.outputs.rx).toEqual([]);
  });
});
