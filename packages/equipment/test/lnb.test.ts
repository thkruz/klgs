import { describe, expect, it } from 'vitest';
import { clampLnbLoFrequency, Lnb, type LnbCondition, type LnbInput, LOOP_TRANSLATION_HZ, LOOPBACK_COUPLING_DB, type LnbState } from '../src/lnb';
import { SignalOrigin } from '../src/signal-origin';
import type { dB, MHz, RfCarrier } from '../src/units';
import cascade from './fixtures/lnb-noise-cascade.json';
import fixture from './fixtures/lnb.json';
import { context, rf, roundTrip, summary } from './rx-rig';

const reference = { isPresent: true, isWarmedUp: true, fractionalFrequencyError: 0 };
const input = (rfCarriers: RfCarrier[] = [], more: Partial<LnbInput> = {}): LnbInput => ({
  rfCarriers,
  loopbackCarriers: [],
  reference,
  isSupplyPowered: true,
  ifCableLossDb: 0,
  ...more,
});

function rig(state: Partial<LnbState> = {}) {
  const ctx = context();
  const lnb = new Lnb(ctx, state);
  const run = (steps: number, i: LnbInput = input(), target: Lnb = lnb) => {
    for (let n = 0; n < steps; n++) {
      ctx.clock.step();
      target.update(i);
    }
  };
  return { ctx, lnb, run };
}

const codes = (lnb: Lnb) => lnb.conditions().map((c) => c.code);

describe('Lnb signal path', () => {
  it('applies the gain at the LNA', () => {
    const { lnb, run } = rig({ gain: 50 as dB });
    run(1, input([rf('a', 7000e6, -80)]));
    expect(lnb.lnaOutputs[0].power).toBe(-30);
    expect(lnb.lnaOutputs[0].origin).toBe(SignalOrigin.LOW_NOISE_AMPLIFIER);
  });

  it('passes nothing without the switch or the supply', () => {
    const { lnb, run } = rig();
    run(1, input([rf('a', 4880e6, -80)], { isSupplyPowered: false }));
    expect(lnb.outputs).toEqual([]);
    expect(lnb.lnaOutputs).toEqual([]);
    expect(lnb.getTotalGain()).toBe(-100);
    expect(lnb.getOutputPower(-50)).toBe(-120);
    expect(lnb.state.noiseTemperature).toBe(290);
    expect(lnb.state.temperature).toBe(25);
    expect(lnb.conditions()).toEqual([]);
  });

  it('locks to the reference only with live power', () => {
    const { lnb, run } = rig();
    const unsupplied = input([], { isSupplyPowered: false });
    run(1, unsupplied);
    expect(lnb.state.isExtRefLocked).toBe(false);
    run(360, unsupplied);
    expect(lnb.state.isExtRefLocked).toBe(false);
    expect(lnb.isAcquiringReference).toBe(false);
    run(360);
    expect(lnb.state.isExtRefLocked).toBe(true);
    run(1, unsupplied);
    expect(lnb.state.isExtRefLocked).toBe(false);
  });

  it('mixes to |RF - LO| and marks high-side injection as inverted', () => {
    const { lnb, run } = rig();
    run(1, input([rf('a', 4880e6, -80)]));
    expect(lnb.outputs[0].frequency).toBeCloseTo(1200e6, 0);
    expect(lnb.outputs[0].isSpectrumInverted).toBe(true);
    expect(lnb.outputs[0].origin).toBe(SignalOrigin.LOW_NOISE_BLOCK);
    lnb.state.loFrequency = 9750 as MHz;
    run(1, input([rf('ku', 11200e6, -80)]));
    expect(lnb.outputs[0].frequency).toBeCloseTo(1450e6, 0);
    expect(lnb.outputs[0].isSpectrumInverted).toBe(false);
  });

  it('cancels an inversion the carrier already has', () => {
    const { lnb, run } = rig();
    run(1, input([{ ...rf('a', 4880e6, -80), isSpectrumInverted: true }]));
    expect(lnb.outputs[0].isSpectrumInverted).toBe(false);
  });

  it('moves the IF down on the low side and up on the inverted side with LO error', () => {
    const { lnb } = rig();
    lnb.state.frequencyError = 1000;
    expect(lnb.calculateIfFrequency(4880e6 as never)).toBeCloseTo(1200e6 + 1000, 3);
    expect(lnb.calculateIfFrequency(7280e6 as never)).toBeCloseTo(1200e6 - 1000, 3);
  });

  it('drops a carrier far outside the IF passband and keeps one inside untouched', () => {
    const { lnb, run } = rig();
    run(1, input([rf('out', 5900e6, -60, 1e4), rf('in', 5000e6, -60)]));
    expect(lnb.outputs.map((c) => c.signalId)).toEqual(['in']);
    expect(lnb.outputs[0].power).toBe(-60);
  });

  it('rolls a carrier off on the passband skirts', () => {
    const { lnb, run } = rig();
    const at = (rfHz: number) => {
      run(1, input([rf('s', rfHz, -60, 10e6)]));
      return lnb.outputs[0]?.power;
    };
    expect(at(5130e6)).toBeCloseTo(-60, 0); // centred on the 950 MHz edge
    expect(at(5155e6)).toBeLessThan(-62); // 25 MHz beyond it
    expect(at(5155e6)).toBeGreaterThan(-66);
    expect(at(5400e6)).toBeUndefined();
  });

  it('passes RF unmixed when sampling directly', () => {
    const { lnb, run } = rig({ isDirectSampling: true, gain: 20 as dB });
    run(1, input([rf('v', 137e6, -60)]));
    expect(lnb.outputs[0].frequency).toBe(137e6);
    expect(lnb.outputs[0].isSpectrumInverted).toBe(false);
    expect(lnb.outputs[0].phaseNoiseDbcHz).toBeUndefined();
  });

  it('keeps the LO range', () => {
    expect([clampLnbLoFrequency(100), clampLnbLoFrequency(5250), clampLnbLoFrequency(2e4)]).toEqual([4000, 5250, 14500]);
  });
});

describe('Lnb test loop and compression', () => {
  const drive = (dbm: number, rfHz = 5943e6, state: Partial<LnbState> = {}) => {
    const r = rig({ gain: 60 as dB, loFrequency: 5250 as MHz, ...state });
    r.run(1, input([], { loopbackCarriers: [rf('loop', rfHz, dbm, 36e6)] }));
    return r.lnb;
  };

  it('brings the loop in through the coupler and translator', () => {
    const lnb = drive(13, 6053e6);
    const [atInput] = lnb.rfInputs({ rfCarriers: [], loopbackCarriers: [rf('loop', 6053e6, 13)] });
    expect(LOOP_TRANSLATION_HZ).toBe(2225e6);
    expect(atInput.frequency).toBe(3828e6);
    expect(atInput.power).toBe(13 - LOOPBACK_COUPLING_DB);
    expect(lnb.outputs[0].frequency).toBeCloseTo(1422e6, -3);
    expect(drive(13, 5943e6).outputs[0].frequency).toBeCloseTo(1532e6, -3);
    expect(drive(13, 6053e6, { loopTranslationMHz: 2300 as MHz }).rfInputs({ rfCarriers: [], loopbackCarriers: [rf('loop', 6053e6, 13)] })[0].frequency).toBe(3753e6);
  });

  it('compresses and reports overload only when driven hard', () => {
    expect(drive(13).compressionDb).toBeLessThan(0.3);
    expect(codes(drive(13))).not.toContain('lnb.input-overload');
    const hard = drive(16);
    expect(hard.compressionDb).toBeGreaterThan(0.5);
    expect(hard.conditions()).toContainEqual({ code: 'lnb.input-overload', compressionDb: hard.compressionDb });
  });
});

describe('Lnb noise, warm-up and lock', () => {
  it('scales its noise floor with bandwidth', () => {
    const { lnb } = rig();
    expect(lnb.getNoiseFloor(10e6) - lnb.getNoiseFloor(1e6)).toBeCloseTo(10, 9);
  });

  it('keeps the gain trim out of the noise temperature', () => {
    const { lnb, run } = rig();
    const expected = 290 * (10 ** 0.06 + (10 ** 1.6 - 1) / 1e4 - 1);
    for (const gain of [65, 0]) {
      lnb.state.gain = gain as dB;
      run(2000);
      expect(lnb.state.noiseTemperature).toBeCloseTo(expected, 1);
    }
  });

  it('matches the first smoothing step toward the Friis target over a grid of noise figures', () => {
    const lnaNfs = [0, 0.1, 0.6, 1, 3, 10, 40, 100, -1, Number.NaN, Number.POSITIVE_INFINITY];
    const mixerNfs = [0, 1, 6, 16, 30, 80, 150, -3, Number.NaN];
    const expected = cascade.expected.map(Number);
    let i = 0;
    for (const lnaNoiseFigure of lnaNfs) {
      for (const mixerNoiseFigure of mixerNfs) {
        const { lnb } = rig({ lnaNoiseFigure, mixerNoiseFigure, noiseTemperature: 0 });
        lnb.update(input());
        const want = expected[i++];
        const got = lnb.state.noiseTemperature;
        if (Number.isFinite(want) && want !== 0) expect(Math.abs(got - want) / Math.abs(want)).toBeLessThan(1e-9);
        else expect(got).toBe(want);
      }
    }
    expect(i).toBe(expected.length);
  });

  it('warms up after a power cycle and starts noisy', () => {
    const { lnb, run } = rig();
    lnb.setPower(false);
    run(1);
    lnb.setPower(true);
    run(60);
    expect(lnb.isThermallyStable()).toBe(false);
    expect(lnb.state.temperature).toBeLessThan(30);
    expect(lnb.state.noiseTemperature).toBeGreaterThan(70);
    expect(codes(lnb)).toContain('lnb.noise-temperature-high');
    run(200 * 60);
    expect(lnb.state.temperature).toBe(50);
    expect(lnb.isThermallyStable()).toBe(true);
    expect(lnb.secondsSincePowerOn).toBeCloseTo(201, 6);
  });

  it('powers up at its factory gain, clears a lock fault and reports the command once', () => {
    const { lnb, run } = rig({ gain: 60 as dB, powerOnGain: 55 as dB, hasRefLockFault: true });
    expect(lnb.setPower(true)).toBeNull();
    expect(lnb.state.gain).toBe(60);
    run(1);
    expect(lnb.state.isExtRefLocked).toBe(false);
    expect(codes(lnb)).toContain('lnb.reference-unlocked');
    expect(lnb.setPower(false)).toEqual({ code: 'lnb.power', isPowered: false });
    expect(lnb.setPower(true)).toEqual({ code: 'lnb.power', isPowered: true });
    expect(lnb.state.gain).toBe(55);
    expect(lnb.state.hasRefLockFault).toBe(false);
    run(6 * 60);
    expect(lnb.state.isExtRefLocked).toBe(true);
  });

  it('follows the reference when locked and free-runs without it', () => {
    const { lnb, run } = rig();
    run(1, input([], { reference: { ...reference, fractionalFrequencyError: 2e-12 } }));
    expect(lnb.state.frequencyError).toBeCloseTo(6080e6 * 2e-12, 6);
    expect(lnb.loPhaseNoiseDbcHz).toBe(-95);
    run(1, input([], { reference: { ...reference, isPresent: false } }));
    expect(lnb.state.isExtRefLocked).toBe(false);
    expect(Math.abs(lnb.state.frequencyError)).toBeGreaterThan(0);
    expect(lnb.loPhaseNoiseDbcHz).toBe(-60);
    expect(codes(lnb)).not.toContain('lnb.reference-unlocked');
  });

  it('reports a degraded noise figure', () => {
    const { lnb, run } = rig({ lnaNoiseFigure: 1.5 });
    run(1);
    expect(lnb.conditions()).toContainEqual({ code: 'lnb.noise-figure-degraded', noiseFigureDb: 1.5 });
  });
});

/** The wording the fixtures carry, from the condition codes. */
function wording(c: LnbCondition): string {
  switch (c.code) {
    case 'lnb.reference-unlocked':
      return 'LNB not locked to reference';
    case 'lnb.noise-temperature-high':
      return `LNB noise temperature high (${c.noiseTemperatureK.toFixed(0)} K)`;
    case 'lnb.noise-figure-degraded':
      return `LNB noise figure degraded (${c.noiseFigureDb.toFixed(2)} dB)`;
    case 'lnb.input-overload':
      return `LNB input overload (${c.compressionDb.toFixed(1)} dB) - gain compression`;
  }
}

describe('Lnb parity and saves', () => {
  it('matches the recorded run of the original module', () => {
    const ctx = context(fixture.seed);
    const lnb = new Lnb(ctx);
    const samples: unknown[] = [];
    let step = 0;
    for (const phase of fixture.phases as any[]) {
      if (phase.power !== undefined) lnb.setPower(phase.power);
      Object.assign(lnb.state, phase.set ?? {});
      for (let i = 1; i <= phase.steps; i++) {
        ctx.clock.step();
        lnb.update(phase.input);
        step++;
        if (i !== 1 && i % (phase.every ?? 30) !== 0 && i !== phase.steps) continue;
        samples.push({
          step,
          state: { ...lnb.state },
          compressionDb: lnb.compressionDb,
          acquiring: lnb.isAcquiringReference,
          noiseFloor: lnb.getNoiseFloor(36e6),
          alarms: lnb.conditions().map(wording),
          lna: lnb.lnaOutputs.map(summary),
          out: lnb.outputs.map(summary),
        });
      }
    }
    expect(roundTrip(samples)).toEqual(fixture.samples);
  });

  it('continues identically from a save taken during warm-up, drift and pull-in', () => {
    const rxInput = input([rf('a', 4880e6, -90, 36e6)], { ifCableLossDb: 3 });
    const noReference = { ...rxInput, reference: { ...reference, isPresent: false } };
    const toSavePoint = () => {
      const r = rig({ gain: 60 as dB });
      r.lnb.setPower(false);
      r.lnb.setPower(true);
      r.run(600, rxInput);
      r.run(120, noReference);
      r.run(60, rxInput);
      return r;
    };
    const a = toSavePoint();
    const b = toSavePoint();
    expect(a.lnb.isAcquiringReference).toBe(true);
    const saved = roundTrip(b.lnb.snapshot());
    const restored = new Lnb(b.ctx, saved.state, saved.memory);
    expect(restored.conditions()).toEqual(a.lnb.conditions());
    for (const i of [rxInput, noReference, rxInput]) {
      for (let n = 0; n < 200; n++) {
        a.run(1, i);
        b.run(1, i, restored);
        expect(restored.snapshot()).toEqual(a.lnb.snapshot());
      }
      expect(restored.outputs).toEqual(a.lnb.outputs);
    }
  });
});
