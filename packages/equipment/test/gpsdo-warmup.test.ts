import { describe, expect, it } from 'vitest';
import { Gpsdo } from '../src/gpsdo';
import { context } from './rigs';

/** A unit switched on with its oven at `temperature`, and a function that runs it. */
function coldStart(temperature: number, warmupDurationS?: number) {
  const { clock, ctx } = context();
  const gpsdo = new Gpsdo(ctx);
  if (warmupDurationS !== undefined) gpsdo.state.warmupDurationS = warmupDurationS;
  gpsdo.setPower(false);
  gpsdo.state.temperature = temperature;
  gpsdo.setPower(true);
  const run = (seconds: number) => {
    for (let i = 0; i < seconds * 60; i++) {
      clock.step();
      gpsdo.update({ disturbance: null });
    }
  };
  return { gpsdo, run };
}

describe('GPSDO warm-up duration', () => {
  it('is 600 s from a 10 C oven when not set', () => {
    expect(coldStart(10).gpsdo.state.warmupTimeRemaining).toBe(600);
    expect(coldStart(25).gpsdo.state.warmupTimeRemaining).toBe(450);
  });

  it('scales the countdown', () => {
    expect(coldStart(10, 20).gpsdo.state.warmupTimeRemaining).toBe(20);
    expect(coldStart(25, 20).gpsdo.state.warmupTimeRemaining).toBe(15);
  });

  it('ends warm, locked and at oven temperature', () => {
    const { gpsdo, run } = coldStart(25, 20);
    run(16);
    expect(gpsdo.state.warmupTimeRemaining).toBe(0);
    expect(gpsdo.state.isLocked).toBe(true);
    expect(gpsdo.conditions()).toEqual([]);
  });

  it('shortens a longer warm-up already under way, and keeps the readouts in range', () => {
    const { gpsdo, run } = coldStart(25);
    run(2);
    gpsdo.state.warmupDurationS = 20;
    run(1);
    expect(gpsdo.state.warmupTimeRemaining).toBe(19);
    expect(gpsdo.state.frequencyAccuracy).toBeLessThanOrEqual(1000);
    expect(gpsdo.state.phaseNoise).toBeLessThanOrEqual(-80);
  });

  it('is saved with the state', () => {
    const { gpsdo } = coldStart(25, 20);
    const { state, memory } = gpsdo.snapshot();
    expect(new Gpsdo(context().ctx, state, memory).state.warmupDurationS).toBe(20);
  });
});

describe('a repeated switch-on command', () => {
  it('leaves a running, locked unit alone', () => {
    const { ctx } = context();
    const gpsdo = new Gpsdo(ctx);
    const before = gpsdo.snapshot();
    gpsdo.setPower(true);
    expect(gpsdo.snapshot()).toEqual(before);
    gpsdo.setGnssSwitch(true);
    expect(gpsdo.snapshot()).toEqual(before);
    expect(gpsdo.outputs.condition).toBe('locked');
  });

  it('keeps a holdover under way', () => {
    const { ctx } = context();
    const gpsdo = new Gpsdo(ctx);
    gpsdo.setGnssSignalPresent(false);
    gpsdo.setPower(true);
    expect(gpsdo.outputs.condition).toBe('holdover');
  });

  it('changes nothing during a warm-up or a holdover', () => {
    const { gpsdo, run } = coldStart(20);
    const upAgain = () => {
      const before = gpsdo.snapshot();
      gpsdo.setGnssSwitch(true);
      expect(gpsdo.snapshot()).toEqual(before);
    };
    upAgain();
    run(7);
    upAgain();
    run(700);
    gpsdo.setGnssSignalPresent(false);
    run(7);
    expect(gpsdo.outputs.condition).toBe('holdover');
    upAgain();
  });
});
