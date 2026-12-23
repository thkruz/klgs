import { describe, expect, it } from 'vitest';
import { SimulationClock } from '../src/clock';
import { randomStreams } from '../src/random';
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

/**
 * The loop alone, on a dish that follows every offset at once, reading a synthetic beam: the C/N falls as
 * 12 (theta / theta3)^2 with the angle on the sky between the offsets and a hidden peak.
 */
function loop(azOffsetDeg = 0) {
  const sim = new SimulationClock();
  const track = new StepTrack({ clock: sim, random: randomStreams(1) }, { azOffsetDeg });
  const beamwidthDeg = 0.507;
  const elDeg = 34.2;
  const beam = { azDeg: -0.15, elDeg: -0.1, peakCnDb: 30 as number | null };
  const lossDb = () => {
    const dAz = (track.state.azOffsetDeg - beam.azDeg) * Math.cos((elDeg * Math.PI) / 180);
    return 12 * (Math.hypot(dAz, track.state.elOffsetDeg - beam.elDeg) / beamwidthDeg) ** 2;
  };
  const run = (seconds: number) => {
    for (let n = Math.round(seconds * 60); n > 0; n--) {
      sim.step();
      const beaconCnDb = beam.peakCnDb === null ? null : beam.peakCnDb - lossDb();
      track.update({ azDeg: 161.8, elDeg, targetAzDeg: 161.8, targetElDeg: elDeg, beamwidthDeg, beaconCnDb });
    }
  };
  return { track, beam, lossDb, run, elStepDeg: track.stepDeg('el', beamwidthDeg, elDeg) };
}

describe('clearing the offsets of a running loop', () => {
  it('climbs again from zero, not from the offsets it held', () => {
    const l = loop();
    l.track.start();
    l.run(60);
    expect(l.track.isConverged).toBe(true);
    expect(Math.abs(l.track.snapshot().memory.held.az)).toBeGreaterThan(l.elStepDeg);
    l.track.clearOffsets();
    expect(l.track.state).toMatchObject({ isEnabled: true, azOffsetDeg: 0, elOffsetDeg: 0 });
    l.run(1);
    expect(l.track.state).toMatchObject({ azOffsetDeg: 0, elOffsetDeg: 0 });
    l.run(60);
    expect(l.lossDb()).toBeLessThan(0.5);
  });
});

describe('step-track arrival', () => {
  it('does not start to read before a slow dish is there', () => {
    const sim = new SimulationClock();
    const track = new StepTrack({ clock: sim, random: randomStreams(1) });
    const target = { azDeg: 100, elDeg: 30 };
    let dishAzDeg = 90;
    const update = () => {
      sim.step();
      return track.update({ azDeg: dishAzDeg, elDeg: 30, targetAzDeg: target.azDeg, targetElDeg: target.elDeg, beamwidthDeg: 1, beaconCnDb: 20 });
    };
    track.start();
    for (let n = 0; n < 600; n++) expect(update()).toBeNull();
    expect(track.snapshot().memory.arrivedAtMs).toBeNull();
    dishAzDeg = 100;
    update();
    expect(track.snapshot().memory.arrivedAtMs).toBe(sim.runMs());
  });
});

describe('step-track hill climb', () => {
  it('does nothing until started, and reports no time or margin', () => {
    const l = loop();
    l.run(10);
    expect(l.track.state).toMatchObject({ azOffsetDeg: 0, elOffsetDeg: 0 });
    expect(l.track.convergedAfterMs).toBeNull();
    expect(l.track.isLockStable).toBe(false);
  });

  it('starts from the offsets already held', () => {
    const l = loop(0.05);
    l.track.start();
    expect(l.track.snapshot().memory.held.az).toBeCloseTo(0.05, 9);
  });

  it('finds the peak within three quarters of a step, taking real time, and follows it when it moves', () => {
    const l = loop();
    l.track.start();
    l.run(5);
    // 0.5 s settle and 1 s dwell per reading: at most a step or two in 5 s
    expect(l.lossDb()).toBeGreaterThan(0.5);
    l.run(115);
    expect(Math.abs(l.track.state.elOffsetDeg - l.beam.elDeg)).toBeLessThan(l.elStepDeg * 0.75);
    expect(l.lossDb()).toBeLessThan(0.2);
    expect(l.track.isConverged).toBe(true);
    expect(l.track.convergedAfterMs).toBeGreaterThan(10_000);
    expect(l.track.convergedAfterMs).toBeLessThan(120_000);
    l.beam.elDeg += 0.1;
    l.run(60);
    expect(l.lossDb()).toBeLessThan(0.2);
  });

  it('keeps the last reading, and stops searching when told to', () => {
    const l = loop();
    l.beam.peakCnDb = null;
    l.track.start();
    l.run(3);
    expect(l.track.isSearching).toBe(true);
    l.beam.peakCnDb = 30;
    l.run(4);
    expect(l.track.isSearching).toBe(false);
    expect(l.track.snapshot().memory.lastMeasuredCnDb).not.toBeNull();
    l.beam.peakCnDb = null;
    l.run(10);
    expect(l.track.isSearching).toBe(true);
    l.track.stop();
    expect(l.track.isActive).toBe(false);
    expect(l.track.isSearching).toBe(false);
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
