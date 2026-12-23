import { describe, expect, it } from 'vitest';
import { S_BAND_LEO_STATION, withoutFading } from '../src';
import { rig } from './rig';

/** Carrier level each second for a minute. */
const levels = (r: ReturnType<typeof rig>) => Array.from({ length: 60 }, () => r.run(1000).downlink!.carrierDbm);
const spread = (values: number[]) => Math.max(...values) - Math.min(...values);

describe('the fading of the first station', () => {
  it('moves the level, and the steady station does not', () => {
    const faded = spread(levels(rig(undefined, S_BAND_LEO_STATION)));
    expect(faded).toBeGreaterThan(0.01); expect(faded).toBeLessThan(1);
    expect(spread(levels(rig()))).toBeLessThan(0.005);
  });

  it('takes nothing else out of the configuration', () => {
    const steady = withoutFading(S_BAND_LEO_STATION);
    expect(steady.path).not.toHaveProperty('fading');
    expect({ ...steady, path: { ...steady.path, fading: S_BAND_LEO_STATION.path.fading } }).toEqual(S_BAND_LEO_STATION);
  });

  it('goes on step for step after a restart', () => {
    const first = rig(undefined, S_BAND_LEO_STATION); first.run(20_000);
    const second = rig(JSON.parse(JSON.stringify(first.save())) as ReturnType<typeof first.save>, S_BAND_LEO_STATION);
    expect(second.run(20_000)).toEqual(first.run(20_000));
  });
});
