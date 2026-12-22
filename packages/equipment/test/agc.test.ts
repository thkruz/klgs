import { describe, expect, it } from 'vitest';
import { Agc, type AgcInput, type dBm, type IfCarrier, SignalOrigin, SimulationClock } from '../src/index';

const carrier = (power: number): IfCarrier =>
  ({ signalId: 'c', power: power as dBm, bandwidth: 1e6, frequency: 1.2e9, modulation: 'QPSK', fec: '3/4', polarization: 'H', isDegraded: false, origin: SignalOrigin.NOTCH_FILTER }) as IfCarrier;
const input = (powers: number[], more: Partial<AgcInput> = {}): AgcInput => ({ carriers: powers.map(carrier), noiseMw: 1e-9, isInputPowered: true, isRepositioning: false, ...more });

function rig() {
  const clock = new SimulationClock();
  const agc = new Agc(clock);
  const run = (ms: number, i: AgcInput) => {
    for (let n = Math.round((ms * 60) / 1000); n > 0; n--) {
      clock.step();
      agc.update(i);
    }
  };
  return { clock, agc, run };
}

describe('Agc', () => {
  it('holds the output at the target level', () => {
    const { agc, run } = rig();
    run(2000, input([-45]));
    expect(agc.state.outputPower).toBeCloseTo(-30, 2);
    expect(agc.outputs[0].power).toBeCloseTo(-30, 2);
    expect(agc.status()).toBe('active');
  });

  it('follows the release time constant', () => {
    const { agc, run } = rig();
    run(100, input([-40], { noiseMw: 0 })); // 6 steps of 16.67 ms toward +10 dB
    expect(agc.state.currentGain).toBeCloseTo(10 * (1 - Math.exp(-(6 * 16.67) / 100)), 6);
  });

  it('holds the gain for 2 s after the input drops, then releases', () => {
    const { agc, run } = rig();
    run(2000, input([-40]));
    const held = agc.state.currentGain;
    run(1900, input([-55]));
    expect(agc.state.currentGain).toBe(held);
    run(1500, input([-55]));
    expect(agc.state.currentGain).toBeCloseTo(25, 1);
  });

  it('keeps a hang through a snapshot', () => {
    const { agc, run, clock } = rig();
    run(2000, input([-40]));
    run(1000, input([-55]));
    const saved = JSON.parse(JSON.stringify(agc.snapshot()));
    const copy = new Agc(clock, saved.state, saved.memory);
    for (let n = 0; n < 90; n++) {
      clock.step();
      agc.update(input([-55]));
      copy.update(input([-55]));
      expect(copy.snapshot()).toEqual(agc.snapshot());
    }
  });

  it('reports each gain limit, but not while the antenna moves', () => {
    const { agc, run } = rig();
    run(4000, input([-90], { noiseMw: 0 }));
    expect(agc.conditions()).toEqual([{ code: 'agc.max-gain', gainDb: 30 }]);
    run(17, input([-90], { noiseMw: 0, isRepositioning: true }));
    expect(agc.conditions()).toEqual([]);
    run(1000, input([20]));
    expect(agc.conditions()).toEqual([{ code: 'agc.min-gain', gainDb: -30 }]);
  });

  it('reports noise only after it has lasted 1 s', () => {
    const { agc, run } = rig();
    run(900, input([], { noiseMw: 1e-5 }));
    expect(agc.conditions()).toEqual([]);
    run(200, input([], { noiseMw: 1e-5 }));
    expect(agc.conditions()).toEqual([{ code: 'agc.noise-only' }]);
  });

  it('passes carriers unchanged in bypass and reports no conditions', () => {
    const { agc, run } = rig();
    agc.state.isBypassed = true;
    run(100, input([-72]));
    expect(agc.outputs[0].power).toBe(-72);
    expect(agc.state.currentGain).toBe(0);
    expect(agc.status()).toBe('bypassed');
    expect(agc.conditions()).toEqual([]);
  });

  it('reads the detector floor with no power ahead of it', () => {
    const { agc, run } = rig();
    run(100, input([], { isInputPowered: false, noiseMw: 1 }));
    expect(agc.state.inputPower).toBe(-120);
    expect(agc.status()).toBe('no-input');
  });
});
