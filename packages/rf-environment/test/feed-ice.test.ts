import type { EquipmentContext } from '@klgs/equipment';
import { describe, expect, it } from 'vitest';
import { FeedIce, type FeedIceInput, type FeedIceSaved, type IceLoad } from '../src/feed-ice';
import { authoredRainCellFactor } from '../src/rain-cell';
import reference from './feed-ice-reference.json';

type Segment = [steps: number, dtS: number, load: string | null, stormMeltDbPerMin: number | null, isHeaterOn: boolean, lossDb: number];

/** The heater's own rate in the reference runs, dB/s. */
const HEATER_DB_PER_S = 1 / 60;

function rig(saved?: FeedIceSaved, startMs = 0) {
  const time = { ms: startMs };
  const ctx: EquipmentContext = {
    clock: { runMs: () => time.ms, nowMs: () => time.ms },
    random: () => {
      throw new Error('no random draws expected');
    },
  };
  const ice = new FeedIce(ctx, saved);
  const step = (dtS: number, input: FeedIceInput) => {
    time.ms += dtS * 1000;
    ice.update(input);
  };
  return { time, ice, step };
}

it('melts over the elapsed interval when restoring a snapshot taken at time zero', () => {
  const { ice, step } = rig({ lossDb: 5, lastRunMs: 0 }, 2000);
  step(1, { load: null, isHeaterOn: true, meltDbPerS: 1 });
  expect(ice.lossDb).toBe(2);
});

const load: IceLoad = { maxDb: 6, timeConstantS: 600 };
const unheated: FeedIceInput = { load, isHeaterOn: false, meltDbPerS: HEATER_DB_PER_S };

describe('FeedIce', () => {
  const loads: Record<string, IceLoad> = reference.loads;

  it.each(reference.runs)('matches the recorded run: $name', ({ startDb, segments }) => {
    const { ice, step } = rig({ lossDb: startDb });
    for (const [steps, dtS, name, storm, isHeaterOn, lossDb] of segments as Segment[]) {
      // Heater on, the load counts only when the storm outpaces the heater.
      const input = {
        load: name && (!isHeaterOn || storm !== null) ? (loads[name] ?? null) : null,
        isHeaterOn,
        meltDbPerS: isHeaterOn && name && storm !== null ? storm / 60 : HEATER_DB_PER_S,
      };
      for (let i = 0; i < steps; i++) step(dtS, input);
      expect(Math.abs(ice.lossDb - lossDb)).toBeLessThanOrEqual(1e-9 * lossDb);
    }
  });

  it('holds while the run clock does', () => {
    const { ice, step } = rig({ lossDb: 9 });
    step(0, unheated);
    expect(ice.lossDb).toBe(9);
  });

  it('brings the loss down to a lighter load', () => {
    const { ice, step } = rig({ lossDb: 9 });
    step(1, unheated);
    expect(ice.lossDb).toBe(load.maxDb);
  });

  it('gives the same numbers after a save and restore', () => {
    const through = rig();
    for (let i = 0; i < 200; i++) through.step(1, unheated);
    const half = rig();
    for (let i = 0; i < 100; i++) half.step(1, unheated);
    const resumed = rig(half.ice.snapshot(), half.time.ms);
    for (let i = 0; i < 100; i++) resumed.step(1, unheated);
    expect(resumed.ice.lossDb).toBe(through.ice.lossDb);
  });
});

describe('authoredRainCellFactor', () => {
  it('is 1 over no ground length and a half over d0', () => {
    expect(authoredRainCellFactor(0, 25)).toBe(1);
    expect(authoredRainCellFactor(35 * Math.exp(-0.015 * 25), 25)).toBeCloseTo(0.5, 12);
  });
});
