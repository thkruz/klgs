import { describe, expect, it } from 'vitest';
import { BEACON_CN_FLOOR_DB, StepTrack, usableBeaconCn } from '../src/step-track';
import { rig } from './pedestal-rig';

function climbing(peakCnDb: number | null = 20, actual = { azDeg: 100.3, elDeg: 30.2 }) {
  const r = rig({ maxRateDegS: 5 });
  r.world.peakCnDb = peakCnDb;
  r.world.actual = actual;
  r.track();
  r.pedestal.setStepTrack(true);
  return r;
}

describe('step track', () => {
  it('is idle until started, and only starts in program track', () => {
    const r = rig();
    expect(r.pedestal.stepTrack.isActive).toBe(false);
    r.pedestal.setStepTrack(true);
    expect(r.pedestal.stepTrack.isActive).toBe(false);
    const c = climbing();
    expect(c.pedestal.stepTrack.isActive).toBe(true);
    c.pedestal.setStepTrack(false);
    expect(c.pedestal.stepTrack.state).toMatchObject({ isEnabled: false, azOffsetDeg: 0, elOffsetDeg: 0 });
  });

  it('steps a tenth of the beamwidth on the sky, with azimuth capped at 85 degrees elevation', () => {
    const track = new StepTrack(rig().ctx);
    expect(track.stepDeg('el', 2, 60)).toBeCloseTo(0.2, 12);
    expect(track.stepDeg('az', 2, 60)).toBeCloseTo(0.4, 12);
    expect(track.stepDeg('az', 2, 89)).toBe(track.stepDeg('az', 2, 85));
  });

  it('finds the beacon peak from the C/N alone, in real time, and follows it when it moves', () => {
    const r = climbing();
    r.run(1.4);
    expect(r.pedestal.stepTrack.state.azOffsetDeg).toBe(0);
    r.run(90);
    expect(r.pedestal.separationDeg(r.world.actual)).toBeLessThan(0.15);
    expect(r.pedestal.stepTrack.isConverged).toBe(true);
    expect(r.pedestal.stepTrack.convergedAfterMs).toBeGreaterThan(5000);
    r.world.actual = { azDeg: 99.7, elDeg: 29.8 };
    r.run(120);
    expect(r.pedestal.separationDeg(r.world.actual)).toBeLessThan(0.15);
  });

  it('locks at 6.5 dB, keeps climbing from 3 dB, and searches below that', () => {
    const on = { azDeg: 100, elDeg: 30 };
    const locked = climbing(6.6, on);
    expect(locked.run(3).isBeaconLocked).toBe(true);
    const weak = climbing(5, on);
    expect(weak.run(3).isBeaconLocked).toBe(false);
    expect(weak.pedestal.stepTrack.isSearching).toBe(false);
    const none = climbing(2.9, on);
    none.run(5);
    expect(none.pedestal.stepTrack.isSearching).toBe(true);
    expect(none.pedestal.stepTrack.state).toMatchObject({ azOffsetDeg: 0, elOffsetDeg: 0 });
    none.world.peakCnDb = null;
    none.run(3);
    expect(none.pedestal.stepTrack.isSearching).toBe(true);
    none.world.peakCnDb = 12;
    none.run(5);
    expect(none.pedestal.stepTrack.isSearching).toBe(false);
    expect(none.pedestal.stepTrack.isLockStable).toBe(true);
  });

  it('starts again from zero offsets on a new target', () => {
    const r = climbing();
    r.run(40);
    expect(r.pedestal.stepTrack.state.azOffsetDeg).not.toBe(0);
    r.pedestal.setTarget(2);
    expect(r.pedestal.stepTrack.state).toMatchObject({ isEnabled: true, azOffsetDeg: 0, elOffsetDeg: 0 });
  });
});

describe('beacon readout', () => {
  it('reports no beacon under the floor or from an unpowered receiver', () => {
    expect(usableBeaconCn(BEACON_CN_FLOOR_DB, true)).toBe(BEACON_CN_FLOOR_DB);
    expect(usableBeaconCn(BEACON_CN_FLOOR_DB - 0.1, true)).toBeNull();
    expect(usableBeaconCn(10, false)).toBeNull();
    expect(usableBeaconCn(Number.NaN, true)).toBeNull();
  });

  it('smooths the displayed C/N and clears it without a beacon', () => {
    const track = new StepTrack(rig().ctx);
    expect(track.readBeacon(10)).toBe(10);
    expect(track.readBeacon(20)).toBeCloseTo(13, 12);
    expect(track.readBeacon(null)).toBeNull();
  });
});
