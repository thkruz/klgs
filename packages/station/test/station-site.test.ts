import { describe, expect, it } from 'vitest';
import { S_BAND_LEO_STATION, StationSite } from '../src';
import type { GroundStationInput, SiteSaved } from '../src';
import { T0, UPLINK_HZ, direction } from './rig';

const idle: GroundStationInput = { predict: null, target: null, uplinkHz: UPLINK_HZ, downlinkHz: 2245e6 };

/** A site with its host and no spacecraft. `step` runs it for `ms` in steps of 100 ms and returns the events. */
function host(saved?: SiteSaved) {
  let t = T0;
  const site = new StationSite('site', () => t, S_BAND_LEO_STATION, saved);
  const step = (ms: number, input = idle, utcMs: number | null = null) =>
    Array.from({ length: ms / 100 }, () => { t += 100; site.update(t, utcMs, input); return site.readResources(); }).flat();
  return { site, step, now: () => t };
}

describe('a station site without a spacecraft', () => {
  it('keeps its own clock and reads its resources', () => {
    const { site, step } = host();
    expect(site.resources).toBeNull();
    expect(step(5000)).toEqual([]);
    // The clock of the mission goes on from the last time it was given, not from the host's.
    step(100, idle, T0 + 1_000_000);
    step(400);
    expect([site.missionTimeMs, site.runningMs]).toEqual([T0 + 1_000_400, 5500]);
    expect(site.resources!.length).toBeGreaterThan(0);
    site.station.setFault('lnb', true); site.changed();
    expect(site.readResources()).toEqual([]);
    expect(step(5000).length).toBeGreaterThan(0);
  });

  it('follows a prediction, and goes on after a restart with the same station', () => {
    const first = host();
    first.step(60_000, { ...idle, predict: direction }, T0);
    const saved: SiteSaved = JSON.parse(JSON.stringify(first.site.snapshot()));
    const next = host(saved);
    expect(next.site.runningMs).toBe(saved.station.runMs);
    expect(next.site.snapshot()).toEqual(saved);
  });
});
