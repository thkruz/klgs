import { describe, expect, it } from 'vitest';
import { KLSAT_TLE, OrbitModel } from '@klgs/passes';
import { fnv1a, randomStreams } from '@klgs/equipment';
import { S_BAND_LEO_STATION } from '@klgs/station';
import { DishMount } from '@klgs/station/dish-mount';

const DAYS = 5;
const STEP_MS = 5000;

describe('the dish on the orbit model', () => {
  it('goes back no turn while the spacecraft is up, over some days with the default travel', () => {
    const orbit = new OrbitModel(KLSAT_TLE);
    const from = Date.UTC(2026, 11, 19);
    let utcMs = from;
    const mount = new DishMount({ clock: { runMs: () => utcMs - from, nowMs: () => utcMs }, random: randomStreams(fnv1a('test')) }, S_BAND_LEO_STATION.pedestal);
    let passes = 0, wasUp = false;
    const unwinds: string[] = [];
    for (; utcMs < from + DAYS * 86_400_000; utcMs += STEP_MS) {
      const before = mount.pedestal.state.targetAzimuthDeg;
      mount.update((t) => orbit.look(t), { hasSupply: true, beamwidthDeg: 2.5, patternLossDb: () => 0 });
      const isUp = orbit.look(utcMs).elDeg > 0;
      // Straight overhead the azimuth can turn by half a turn in one step, never by most of a whole one.
      if (isUp && wasUp && Math.abs(mount.pedestal.state.targetAzimuthDeg - before) > 270) unwinds.push(new Date(utcMs).toISOString());
      if (isUp && !wasUp) passes++;
      wasUp = isUp;
    }
    expect(passes).toBeGreaterThan(10);
    expect(unwinds).toEqual([]);
    expect(mount.view().conditions).not.toContain('pedestal.pass-beyond-travel');
  }, 60_000);
});
