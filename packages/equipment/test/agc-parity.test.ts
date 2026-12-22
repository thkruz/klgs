import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { Agc, type AgcState } from '../src/agc';
import type { IfCarrier } from '../src/units';

type Run = [steps: number, carriersDbm: number[], noiseMw: number, powered: boolean, repositioning: boolean, bypass: boolean];
type Sample = [step: number, gain: number, input: number, output: number, carriersDbm: number[], status: string, conditions: string[]];
const trace = JSON.parse(readFileSync(new URL('./fixtures/agc-trace.json', import.meta.url), 'utf8')) as {
  stepMs: number;
  initialState: AgcState;
  schedule: Run[];
  samples: Sample[];
};

/** The arithmetic is the same as in the recorded loop, so only rounding may differ. */
const TOLERANCE_DB = 1e-9;

it('repeats the recorded loop through levelling, interference, fades, rails, bypass and noise only', () => {
  let runMs = 0;
  const agc = new Agc({ runMs: () => runMs, nowMs: () => runMs }, { ...trace.initialState });
  const steps = trace.schedule.flatMap((run) => Array<Run>(run[0]).fill(run));
  const expected = new Map(trace.samples.map((s) => [s[0], s]));
  let worstDb = 0;
  steps.forEach(([, carriersDbm, noiseMw, isInputPowered, isRepositioning, bypass], i) => {
    runMs = (i + 1) * trace.stepMs;
    agc.state.isBypassed = bypass;
    const carriers = carriersDbm.map((power) => ({ power, origin: SignalOrigin.IF_FILTER }) as unknown as IfCarrier);
    agc.update({ carriers, noiseMw, isInputPowered, isRepositioning });
    const sample = expected.get(i);
    if (!sample) return;
    const [, gain, input, output, outputs, status, conditions] = sample;
    const got = [agc.state.currentGain, agc.state.inputPower, agc.state.outputPower, ...agc.outputs.map((c) => c.power)];
    const want = [gain, input, output, ...outputs];
    expect(got.length, `step ${i}`).toBe(want.length);
    got.forEach((value, k) => (worstDb = Math.max(worstDb, Math.abs(value - want[k]!))));
    expect([agc.status(), agc.conditions().map((c) => c.code)], `step ${i}`).toEqual([status, conditions]);
  });
  expect(worstDb).toBeLessThanOrEqual(TOLERANCE_DB);
});
