import { describe, expect, it } from 'vitest';
import { Hpa } from '../src/hpa';
import { totalPowerDbm } from '../src/hpa-protection';
import { RfFrontEnd } from '../src/rf-front-end';
import { hpaRig, ON } from './hpa-rig';
import { rig as frontEndRig, toInput } from './rf-front-end-rig';
import { newWorld } from './rf-front-end-script';
import { hpaCarriers } from './rigs';

const codes = (unit: Hpa) => unit.conditions().map((c) => c.code);
const limiting = { code: 'hpa.limiting', limitDbm: 50 };
/** Back-off 3 commands 56 dBm, over the 52 dBm trip level. */
function tripping() {
  const r = hpaRig({ tripDbm: 52 }, { ...ON, backOff: 3 });
  r.input.carriers = hpaCarriers(1, 10);
  return r;
}

describe('output limit', () => {
  it('holds the total output at the limit and keeps the operator back-off', () => {
    const { unit, step } = hpaRig({ limitDbm: 50 }, { ...ON, backOff: 3 }, 2);
    step();
    expect(unit.state.outputPower).toBeCloseTo(50, 6);
    expect(totalPowerDbm(unit.outputs)).toBeCloseTo(50, 6);
    expect(unit.state.backOff).toBe(3);
  });

  it('leaves a demand within the tolerance, and level control off or failed, alone', () => {
    const near = hpaRig({ limitDbm: 50 }, { ...ON, backOff: 8.96 });
    near.step();
    expect(near.unit.state.outputPower).toBeCloseTo(50.04, 6);
    expect(near.unit.isLimiting).toBe(false);
    const { unit, input, step } = hpaRig({ limitDbm: 50 }, { ...ON, backOff: 3 });
    input.carriers = hpaCarriers(1, 10);
    unit.setLimiterFailed(true);
    step();
    expect(unit.state.outputPower).toBeCloseTo(56, 6);
    expect(unit.snapshot().memory.limiter?.isFailed).toBe(true);
    unit.setLimiterFailed(false);
    expect(unit.state.outputPower).toBeCloseTo(50, 6);
    unit.setAlcEnabled(false);
    expect(unit.isLimiting).toBe(false);
    expect(unit.state.outputPower).toBeGreaterThan(50);
  });

  it('compares the ALC end stop against the effective back-off', () => {
    const { unit, input, step } = hpaRig({ limitDbm: 50 }, { ...ON, backOff: 3 });
    input.carriers = hpaCarriers(1, -15);
    step();
    expect(unit.state.isAlcAtLimit).toBe(true);
    expect(codes(unit)).toContain('hpa.alc-at-max-gain');
    // The output back-off is then between the operator's 3 dB and the 9 dB of the limit.
    input.carriers = hpaCarriers(1, 35);
    step();
    expect(codes(unit)).toContain('hpa.alc-at-min-gain');
  });

  it('is limiting only with level control in range and carriers out', () => {
    const { unit, input, step } = hpaRig({ limitDbm: 50 }, { ...ON, backOff: 3 });
    step();
    expect(unit.isLimiting).toBe(true);
    expect(unit.conditions()).toContainEqual({ code: 'hpa.output-limited', limitDbm: 50 });
    input.carriers = [];
    step();
    expect(unit.isLimiting).toBe(false);
    input.carriers = hpaCarriers(1, -30);
    step();
    expect(unit.state.isAlcAtLimit).toBe(true);
    expect(unit.isLimiting).toBe(false);
  });

  it('reports each episode once', () => {
    const { unit, input, step, ctx } = hpaRig({ limitDbm: 50 }, { ...ON, backOff: 3 });
    expect(step(5)).toEqual([limiting]);
    input.carriers = [];
    expect(step(2)).toEqual([]);
    input.carriers = hpaCarriers(1, 0);
    expect(step(2)).toEqual([]);
    const saved = unit.snapshot();
    const copy = new Hpa(ctx, saved.state, saved.memory, { limitDbm: 50 });
    expect(copy.update(input)).toEqual([]);
    unit.setBackOff(12);
    unit.setBackOff(3);
    expect(step()).toEqual([limiting]);
    unit.toggleOutput();
    unit.toggleOutput();
    expect(step()).toEqual([limiting]);
    unit.setPower(false);
    unit.setPower(true);
    expect(step()).toEqual([limiting]);
  });
});

describe('high power trip', () => {
  it('detects the sum of the carriers, with level control on or off', () => {
    for (const isAlcEnabled of [true, false]) {
      const { unit, input, step } = hpaRig({ tripDbm: 54 }, { ...ON, backOff: 3, isAlcEnabled, ratedInputDbm: 8 as never }, 2);
      input.carriers = hpaCarriers(2, 10);
      unit.update(input);
      expect(unit.outputs.every((c) => c.power < 54)).toBe(true);
      expect(totalPowerDbm(unit.outputs)).toBeGreaterThan(54);
      step(20);
      expect(unit.trip).not.toBeNull();
    }
  });

  it('power folded back past saturation below the level does not trip', () => {
    const { unit, input, step } = hpaRig({ tripDbm: 58 }, { ...ON, isAlcEnabled: false });
    input.carriers = hpaCarriers(1, 45);
    step(60);
    expect(unit.state.outputPower).toBeLessThan(58);
    // The drive is far past the peak of the curve.
    expect(unit.state.inputPower! - unit.state.attenuationDb! + 60).toBeGreaterThan(unit.psatDbm);
    expect(unit.trip).toBeNull();
  });

  it('needs 200 ms and three readings in a row', () => {
    const fast = tripping();
    expect(fast.step(12)).toEqual([]);
    expect(fast.step()).toMatchObject([{ code: 'hpa.high-power-trip' }]);

    const slow = tripping();
    slow.clock.step(600);
    expect(slow.step()).toEqual([]);
    slow.clock.step(600);
    expect(slow.step()).toEqual([]);
    expect(slow.step()).toHaveLength(1);
  });

  it('a reading at or under the level clears the counters', () => {
    const { unit, input, step } = tripping();
    step(10);
    input.carriers = [];
    step();
    expect(unit.snapshot().memory.trip).toMatchObject({ latched: null, overMs: 0, readings: 0 });
    input.carriers = hpaCarriers(1, 10);
    expect(step(12)).toEqual([]);
    expect(step()).toHaveLength(1);
  });

  it('latches, switches off and clears the outputs at once', () => {
    const { unit, step } = tripping();
    const events = step(13);
    expect(events).toEqual([{ code: 'hpa.high-power-trip', levelDbm: unit.trip!.levelDbm, causes: ['level-control-fault'] }]);
    expect(unit.trip!.levelDbm).toBeCloseTo(56, 6);
    expect(unit.state.isHpaEnabled).toBe(false);
    expect(unit.state.isHpaSwitchEnabled).toBe(false);
    expect(unit.outputs).toEqual([]);
    expect(unit.distortion).toEqual([]);
    expect(unit.conditions()).toContainEqual({ code: 'hpa.high-power-trip', ...unit.trip! });
    expect(unit.operatingState).toBe('standby');
    expect(unit.notReadyReason).toBe('tripped');
  });

  it.each([
    ['on', true],
    ['off', false],
  ])('a lost 20 dB pad with level control %s', (_name, isAlcEnabled) => {
    const { unit, input, step } = hpaRig({ tripDbm: 52, inputLimitDbm: 10 }, { ...ON, isAlcEnabled, ratedInputDbm: -4 as never });
    step(30);
    expect(unit.trip).toBeNull();
    input.carriers = hpaCarriers(1, 20);
    step(30);
    if (isAlcEnabled) expect(unit.trip).toBeNull();
    else expect(unit.trip?.causes).toEqual(['level-control-off', 'input-overdrive']);
  });

  it('names a drive above the control range', () => {
    const { unit, input, step } = hpaRig({ tripDbm: 52 }, ON);
    input.carriers = hpaCarriers(1, 45);
    step(13);
    expect(unit.trip?.causes).toEqual(['drive-above-control-range']);
  });

  it('names input overdrive with level control on', () => {
    const { unit, step } = hpaRig({ tripDbm: 52, inputLimitDbm: -10 }, { ...ON, backOff: 3 });
    step(13);
    expect(unit.trip?.causes).toEqual(['input-overdrive']);
  });

  it('stays latched through the switches, power and a restore', () => {
    const { unit, step, ctx, input } = tripping();
    step(13);
    const latched = unit.trip;
    expect(unit.toggleOutput()).toEqual({ code: 'hpa.enable-blocked-tripped' });
    unit.setAlcEnabled(false);
    unit.setPower(false);
    step();
    unit.setPower(true);
    unit.state.isHpaEnabled = true;
    step();
    expect(unit.state.isHpaEnabled).toBe(false);
    expect(unit.outputs).toEqual([]);
    const saved = JSON.parse(JSON.stringify(unit.snapshot()));
    const copy = new Hpa(ctx, saved.state, saved.memory, { tripDbm: 52 });
    copy.update(input);
    expect(copy.trip).toEqual(latched);
    unit.restore(saved);
    expect(unit.trip).toEqual(latched);
  });

  it('puts out nothing while latched, whatever the host writes', () => {
    const { unit, step } = tripping();
    step(13);
    unit.state.isHpaEnabled = true;
    unit.setBackOff(3.5);
    expect(unit.outputs).toEqual([]);
    expect(unit.state.outputPower).toBe(-90);
  });

  it('refuses a reset without power or with the output still over', () => {
    const { unit, step } = tripping();
    step(13);
    unit.setPower(false);
    expect(unit.resetBlockReason).toBe('unpowered');
    expect(unit.resetTrip()).toEqual({ code: 'hpa.trip-reset-refused', reason: 'unpowered' });
    unit.setPower(true);
    // The last outputs stay after a restore, so a transmitting unit can get a save with a latched trip and the enable on.
    const saved = unit.snapshot();
    unit.restore({ state: saved.state, memory: { ...saved.memory, trip: undefined } });
    unit.toggleOutput();
    saved.state.isHpaEnabled = true;
    unit.restore(saved);
    expect(unit.resetBlockReason).toBe('above-trip-level');
    expect(unit.resetTrip()).toEqual({ code: 'hpa.trip-reset-refused', reason: 'above-trip-level' });
  });

  it('a reset leaves the output off, and a lasting cause trips again', () => {
    const { unit, step } = tripping();
    expect(unit.resetTrip()).toBeNull();
    step(13);
    expect(unit.resetBlockReason).toBeNull();
    expect(unit.resetTrip()).toEqual({ code: 'hpa.trip-reset' });
    expect(unit.trip).toBeNull();
    expect(unit.notReadyReason).toBe('output-off');
    expect(unit.snapshot().memory.trip).toEqual({ latched: null, overMs: 0, readings: 0, lastRunMs: expect.any(Number) });
    unit.toggleOutput();
    expect(step(13)).toMatchObject([{ code: 'hpa.high-power-trip' }]);
  });
});

describe('without options', () => {
  it('adds nothing to memory, events or readings', () => {
    const { unit, step } = hpaRig({}, { ...ON, backOff: 0 });
    unit.setLimiterFailed(true);
    expect(step(30)).toEqual([]);
    expect(Object.keys(unit.snapshot().memory).sort()).toEqual(['carrierToIm3Db', 'isThermalPrimed', 'lastThermalRunMs', 'twoToneInputDbm']);
    expect([unit.trip, unit.isLimiting, unit.warmupRemainingMs, unit.operatingState]).toEqual([null, false, 0, 'transmit']);
  });

  it('front end passes the options on and marks the events', () => {
    const { clock, random } = frontEndRig();
    const rf = new RfFrontEnd({ clock, random }, undefined, { hpa: { limitDbm: 0 } });
    rf.hpa.state.isPowered = true;
    if (!rf.hpa.state.isHpaEnabled) rf.hpa.toggleOutput();
    clock.step();
    const world = newWorld();
    expect(rf.update(toInput(world))).toEqual([]);
    rf.hpa.update = () => [{ code: 'hpa.limiting', limitDbm: 0 }];
    expect(rf.update(toInput(world))).toEqual([{ module: 'hpa', code: 'hpa.limiting', limitDbm: 0 }]);
  });
});
