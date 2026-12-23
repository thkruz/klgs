import { describe, expect, it } from 'vitest';
import { normalizeAzimuth, Pedestal, shortestPathAzimuth } from '../src/pedestal';
import { rig } from './pedestal-rig';

const manualMove = (r: ReturnType<typeof rig>, azDeg: number, elDeg: number) => {
  r.pedestal.stageAzimuth(azDeg);
  r.pedestal.stageElevation(elDeg);
  r.pedestal.apply();
};

describe('servo', () => {
  it('respects the rate and acceleration limits and arrives once', () => {
    const r = rig({ maxRateDegS: 2, maxAccelDegS2: 1 });
    // A command before the first step is not an arrival: there is no earlier target to step from.
    r.step();
    manualMove(r, 20, 0);
    let last = 0;
    let lastRate = 0;
    let arrivals = 0;
    for (let n = 0; n < 60 * 20; n++) {
      const out = r.step();
      const rate = (out.azimuthDeg - last) * 60;
      expect(rate).toBeLessThanOrEqual(2 + 1e-9);
      // The landing step may stop short of the braking curve.
      if (out.isSlewing) expect(rate - lastRate).toBeLessThanOrEqual(1 / 60 + 1e-9);
      last = out.azimuthDeg;
      lastRate = rate;
      if (out.hasArrived) arrivals++;
    }
    expect(last).toBe(20);
    expect(arrivals).toBe(1);
    expect(r.pedestal.state.isSlewing).toBe(false);
  });

  it('wraps to the shorter way and normalizes', () => {
    expect(shortestPathAzimuth(350, 10)).toBe(370);
    expect(shortestPathAzimuth(10, 350)).toBe(-10);
    expect(shortestPathAzimuth(0, 180)).toBe(180);
    expect(shortestPathAzimuth(730, 10)).toBe(730);
    expect(shortestPathAzimuth(715, 10)).toBe(730);
    expect(shortestPathAzimuth(-700, 350)).toBe(-730);
    expect(normalizeAzimuth(-10)).toBe(350);
    const r = rig({ azContinuous: true }, { state: { azimuthDeg: 350 } });
    r.pedestal.setTrackingMode('program-track');
    r.pedestal.setTarget('a');
    r.world.predicted = { azDeg: 10, elDeg: 0 };
    const out = r.run(20);
    expect(out.azimuthDeg).toBeCloseTo(370, 6);
    expect(out.normalizedAzimuthDeg).toBeCloseTo(10, 6);
  });

  it('moves a continuous mount through north by the shorter way, and one with a cable wrap as commanded', () => {
    const r = rig({ azContinuous: true }, { state: { azimuthDeg: 359 } });
    manualMove(r, 2, 0);
    expect(r.pedestal.state.targetAzimuthDeg).toBe(361);
    const out = r.run(5);
    expect(out.azimuthDeg).toBe(361);
    expect(out.normalizedAzimuthDeg).toBeCloseTo(1, 9);
    const wrapped = rig({}, { state: { azimuthDeg: 359 } });
    manualMove(wrapped, -358, 0);
    expect(wrapped.pedestal.state.targetAzimuthDeg).toBe(1);
  });

  it('spends a UTC jump at the rate limit', () => {
    const r = rig({ maxRateDegS: 1 });
    manualMove(r, 40, 0);
    r.step();
    r.offset.utcMs += 30_000;
    const out = r.step();
    expect(out.azimuthDeg).toBeGreaterThan(29);
    expect(out.azimuthDeg).toBeLessThan(31);
  });

  it('does not treat a run time jump as more than a long frame', () => {
    const r = rig({ maxRateDegS: 1 });
    manualMove(r, 40, 0);
    r.run(2);
    const before = r.pedestal.state.azimuthDeg;
    r.offset.runMs += 600_000;
    r.offset.utcMs += 600_000;
    expect(r.step().azimuthDeg - before).toBeLessThanOrEqual(5 + 1e-9);
  });
});

describe('travel limits', () => {
  it('faults an azimuth outside the range and accepts its ends', () => {
    const r = rig({ azRangeDeg: [-10, 10] });
    r.pedestal.stageAzimuth(10);
    r.pedestal.apply();
    expect(r.pedestal.state.targetAzimuthDeg).toBe(10);
    r.pedestal.stageAzimuth(0.1);
    r.pedestal.apply();
    expect(r.pedestal.conditions()).toContainEqual({ code: 'pedestal.azimuth-limit', valueDeg: 10.1, minDeg: -10, maxDeg: 10 });
    expect(r.pedestal.state.targetAzimuthDeg).toBe(10);
    r.pedestal.discard();
    expect(r.pedestal.state.fault).toBeNull();
  });

  it('goes back a turn when a track reaches the end of the cable wrap', () => {
    const r = rig({ maxRateDegS: 5 }, { state: { azimuthDeg: 535, elevationDeg: 30, trackingMode: 'program-track', targetId: 1 } });
    r.world.predicted = { azDeg: 178, elDeg: 30 };
    expect(r.run(5).azimuthDeg).toBeCloseTo(538, 6);
    r.world.predicted = { azDeg: 182, elDeg: 30 };
    const out = r.run(1);
    expect(out.azimuthDeg).toBeLessThan(538);
    expect(out.isLocked).toBe(false);
    const back = r.run(90);
    expect(back.azimuthDeg).toBeCloseTo(182, 6);
    expect(back.isLocked).toBe(true);
    expect(r.pedestal.state.fault).toBeNull();
  });

  it('stops a track at the end of its travel, and clears the fault when the target comes back', () => {
    const r = rig({ azRangeDeg: [-10, 90], elRangeDeg: [10, 80] }, { state: { elevationDeg: 30, trackingMode: 'program-track', targetId: 1 } });
    r.world.predicted = { azDeg: 100, elDeg: 85 };
    const out = r.run(60);
    expect(out.azimuthDeg).toBeCloseTo(90, 6);
    expect(out.elevationDeg).toBeCloseTo(80, 6);
    expect(out.isLocked).toBe(false);
    expect(r.pedestal.conditions()).toContainEqual({ code: 'pedestal.azimuth-limit', valueDeg: 100, minDeg: -10, maxDeg: 90 });
    r.world.predicted = { azDeg: 60, elDeg: 5 };
    expect(r.run(60).elevationDeg).toBeCloseTo(10, 6);
    expect(r.pedestal.state.fault).toBeNull();
    expect(r.pedestal.state.isLocked).toBe(false);
  });

  it('clamps a staged elevation and faults a park position outside the range', () => {
    const r = rig({ elRangeDeg: [10, 80] });
    r.pedestal.stageElevation(200);
    expect(r.pedestal.state.stagedElevationDeg).toBe(80);
    r.pedestal.stageTrackingMode('stow');
    r.pedestal.apply();
    expect(r.pedestal.state.fault?.code).toBe('pedestal.elevation-limit');
  });
});

describe('direct commands', () => {
  it('drives to a commanded position at the rate limit instead of jumping there', () => {
    const r = rig({ maxRateDegS: 2 });
    r.step();
    r.pedestal.setAzimuth(20);
    r.pedestal.setElevation(10);
    expect(r.pedestal.state).toMatchObject({ azimuthDeg: 0, elevationDeg: 0, targetAzimuthDeg: 20, targetElevationDeg: 10 });
    const early = r.run(3);
    expect(early.isSlewing).toBe(true);
    expect(early.azimuthDeg).toBeLessThanOrEqual(6);
    expect(r.run(20)).toMatchObject({ azimuthDeg: 20, elevationDeg: 10, isSlewing: false });
  });

  it('refuses a position outside the travel with a fault, and the next good command clears it', () => {
    const r = rig({ azRangeDeg: [-10, 10], elRangeDeg: [5, 80] }, { state: { elevationDeg: 20 } });
    r.pedestal.setAzimuth(11);
    expect(r.pedestal.state.fault?.code).toBe('pedestal.azimuth-limit');
    r.pedestal.setElevation(91);
    expect(r.pedestal.state.fault).toEqual({ code: 'pedestal.elevation-limit', valueDeg: 91, minDeg: 5, maxDeg: 80 });
    expect(r.pedestal.state).toMatchObject({ targetAzimuthDeg: 0, targetElevationDeg: 20 });
    r.pedestal.adjustElevation(500);
    expect(r.pedestal.state).toMatchObject({ targetElevationDeg: 80, fault: null });
  });

  it('adds up repeated steps, and takes none outside MANUAL', () => {
    const r = rig();
    for (let i = 0; i < 3; i++) r.pedestal.adjustAzimuth(1);
    expect(r.pedestal.state).toMatchObject({ azimuthDeg: 0, targetAzimuthDeg: 3 });
    r.track();
    r.pedestal.setAzimuth(50);
    r.pedestal.adjustElevation(5);
    expect(r.run(1)).toMatchObject({ azimuthDeg: 100, elevationDeg: 30 });
  });

  it('turns the feed with its rotator', () => {
    const r = rig();
    r.pedestal.setPolarization(120);
    expect(r.pedestal.state).toMatchObject({ polarizationDeg: 0, targetPolarizationDeg: 90 });
    expect(r.run(30).polarizationDeg).toBeCloseTo(90, 2);
  });

  it('places the dish at once for a setup, at rest and inside its travel', () => {
    const r = rig({ elRangeDeg: [5, 80] });
    r.pedestal.placeAt({ azDeg: 45, elDeg: 90 });
    expect(r.pedestal.state).toMatchObject({ azimuthDeg: 45, elevationDeg: 80, isSlewing: false });
    expect(r.run(2)).toMatchObject({ azimuthDeg: 45, elevationDeg: 80, hasArrived: false });
  });
});

describe('modes', () => {
  it('keeps the running mode until a staged STOW is applied, then drives to zenith', () => {
    const r = rig();
    r.track();
    r.pedestal.stageTrackingMode('stow');
    expect(r.pedestal.state.trackingMode).toBe('program-track');
    r.pedestal.apply();
    expect(r.pedestal.state.trackingMode).toBe('stow');
    expect(r.pedestal.state.targetId).toBeNull();
    const out = r.run(1);
    expect(out.isRepositioning).toBe(true);
    expect(out.lock).toBe('unlocked');
    expect(r.run(30).elevationDeg).toBeCloseTo(90, 6);
  });

  it('reads locked on a stale prediction and follows the polarization skew', () => {
    const r = rig();
    r.world.actual = { azDeg: 105, elDeg: 30 };
    r.world.predicted = { azDeg: 100, elDeg: 30, polarizationSkewDeg: 120 };
    r.track();
    const out = r.run(30);
    expect(out.isLocked).toBe(true);
    expect(out.polarizationDeg).toBeCloseTo(90, 9);
    r.world.predicted = null;
    expect(r.step().isLocked).toBe(false);
  });

  it('marks a move to a far target at once', () => {
    const r = rig();
    r.track();
    r.pedestal.setTarget(2, { azDeg: 140, elDeg: 30 });
    expect(r.pedestal.state).toMatchObject({ isSlewing: true, isLocked: false, isBeaconLocked: false });
  });

  it('under an ACU fault stops tracking, reads unknown and still takes manual moves', () => {
    const r = rig();
    r.track();
    r.world.more = { isAcuFaulted: true };
    r.world.predicted = { azDeg: 140, elDeg: 30 };
    const out = r.run(5);
    expect(out.azimuthDeg).toBeCloseTo(100, 6);
    expect(out.lock).toBe('unknown');
    r.pedestal.setTrackingMode('manual');
    manualMove(r, 5, 0);
    expect(r.run(10).azimuthDeg).toBeCloseTo(105, 6);
  });

  it('declares auto-track lock 3 s after the switch', () => {
    const r = rig();
    r.world.peakCnDb = null;
    r.pedestal.setAutoTrack(true, { azDeg: 0, elDeg: 0 });
    expect(r.run(2.9).isLocked).toBe(false);
    expect(r.run(0.2).isLocked).toBe(true);
    r.pedestal.setAutoTrack(true, null);
    expect(r.pedestal.conditions().map((c) => c.code)).toContain('pedestal.auto-track-failed');
  });
});

describe('a pending auto-track lock', () => {
  it.each([
    ['a direct command', (p: Pedestal) => p.setAzimuth(20)],
    ['a staged command', (p: Pedestal) => { p.stageAzimuth(20); p.apply(); }],
    ['a setup', (p: Pedestal) => p.placeAt({ azDeg: 20 })],
  ])('is dropped by %s', (_, move) => {
    const r = rig();
    r.world.peakCnDb = null;
    r.pedestal.setAutoTrack(true, { azDeg: 0, elDeg: 0 });
    r.run(1);
    move(r.pedestal);
    expect(r.run(10).isLocked).toBe(false);
  });
});

describe('power', () => {
  it('drops to manual, holds still without power, and is operational 3 s after power on', () => {
    const r = rig({}, { state: { isOperational: false, isPowered: false } });
    r.pedestal.setPower(true);
    r.run(2.9);
    expect(r.pedestal.state.isOperational).toBe(false);
    r.run(0.2);
    expect(r.pedestal.state.isOperational).toBe(true);
    r.track();
    r.pedestal.setStepTrack(true);
    r.pedestal.setPower(false);
    expect(r.pedestal.state).toMatchObject({ trackingMode: 'manual', targetAzimuthDeg: r.pedestal.state.azimuthDeg });
    expect(r.pedestal.stepTrack.state).toMatchObject({ isEnabled: false, azOffsetDeg: 0 });
    expect(r.pedestal.conditions()).toEqual([]);
  });

  it('takes no command for 3 s after a power cycle', () => {
    const r = rig();
    r.pedestal.setPower(false);
    expect(r.pedestal.state.isOperational).toBe(false);
    r.run(10);
    r.pedestal.setPower(true);
    r.pedestal.setAzimuth(20);
    expect(r.pedestal.state.targetAzimuthDeg).toBe(0);
    expect(r.pedestal.conditions()).toContainEqual({ code: 'pedestal.not-operational' });
    r.run(3.1);
    r.pedestal.setAzimuth(20);
    expect(r.run(20).azimuthDeg).toBe(20);
  });

  it('starts up again after a plant outage and goes back to its track by itself', () => {
    const r = rig();
    r.track();
    r.world.more = { hasSupply: false };
    r.run(5);
    r.world.predicted = { azDeg: 110, elDeg: 30 };
    r.world.more = {};
    expect(r.run(2.9).azimuthDeg).toBeCloseTo(100, 6);
    expect(r.pedestal.state.trackingMode).toBe('program-track');
    expect(r.run(10).azimuthDeg).toBeCloseTo(110, 6);
  });

  it('does not move without plant supply', () => {
    const r = rig();
    manualMove(r, 20, 0);
    r.world.more = { hasSupply: false };
    expect(r.run(5).azimuthDeg).toBe(0);
  });
});

describe('wind', () => {
  it('reports de-pointing and combines it in quadrature, never below calm', () => {
    const r = rig({ windDePointingDegPerMps: 0.01, pointingSigmaDeg: 0.3 });
    r.world.more = { windSpeedMps: 40 };
    expect(r.step().windDePointingDeg).toBeCloseTo(0.4, 12);
    expect(r.pedestal.offAxisDeg({ azDeg: 0, elDeg: 0 })).toBeCloseTo(0.5, 12);
    r.world.more = { windSpeedMps: -5 };
    expect(r.step().windDePointingDeg).toBe(0);
  });
});

describe('wind load', () => {
  it('goes with the square of the wind speed', () => {
    const r = rig({ windDePointing: { deg: 0.1, atMps: 20 } });
    r.world.more = { windSpeedMps: 20 };
    expect(r.step().windDePointingDeg).toBeCloseTo(0.1, 12);
    r.world.more = { windSpeedMps: 10 };
    expect(r.step().windDePointingDeg).toBeCloseTo(0.025, 12);
  });
});

describe('snapshot', () => {
  it('continues a climb identically after a restore', () => {
    const a = rig({ maxRateDegS: 5 });
    a.world.actual = { azDeg: 100.3, elDeg: 30.2 };
    a.track();
    a.pedestal.setStepTrack(true);
    a.run(7.3);
    const saved = a.pedestal.snapshot();
    const b = rig({ maxRateDegS: 5 });
    b.world.actual = a.world.actual;
    b.run(8.3);
    b.pedestal.restore(saved);
    expect(b.pedestal.snapshot()).toEqual(saved);
    a.run(15);
    b.run(15);
    expect(b.pedestal.outputs).toEqual(a.pedestal.outputs);
  });

  it('a save without memory holds still in manual and snaps a locked program track', () => {
    const ctx = rig().ctx;
    const still = new Pedestal(ctx, {}, { state: { azimuthDeg: 40, targetAzimuthDeg: 90 } });
    expect(still.state.targetAzimuthDeg).toBe(40);
    const r = rig({}, { state: { trackingMode: 'program-track', targetId: 1, isBeaconLocked: true } });
    expect(r.step().azimuthDeg).toBe(100);
  });
});

describe('host hooks', () => {
  it('works on state objects the host owns', () => {
    const owned = Pedestal.defaultState();
    const stepState = { isEnabled: false, azOffsetDeg: 0.2, elOffsetDeg: -0.1, beaconCnDb: 7 };
    const { ctx } = rig();
    const pedestal = new Pedestal(ctx, {}, { state: { azimuthDeg: 40 } }, { state: owned, stepTrackState: stepState });
    expect(pedestal.state).toBe(owned);
    expect(owned.targetAzimuthDeg).toBe(40);
    expect(pedestal.stepTrack.state).toBe(stepState);
    expect(stepState).toEqual({ isEnabled: false, azOffsetDeg: 0.2, elOffsetDeg: -0.1, beaconCnDb: 7 });
    pedestal.setTrackingMode('program-track');
    pedestal.setStepTrack(true);
    expect(stepState.isEnabled).toBe(true);
    expect(pedestal.snapshot().stepTrack.state).toEqual(stepState);
  });

  it('reports arrival and lock changes inside the step, and runs due timers on request', () => {
    const r = rig();
    const events: string[] = [];
    r.world.more = {
      frameMs: 100,
      onArrival: () => events.push('arrived'),
      onTrackLockChange: () => events.push(`lock ${r.pedestal.state.isLocked}`),
    };
    r.track();
    expect(events).toEqual(['lock true']);
    r.pedestal.setTrackingMode('manual');
    r.step();
    r.pedestal.stageAzimuth(1);
    r.pedestal.apply();
    r.run(5);
    expect(events).toEqual(['lock true', 'arrived']);
    r.pedestal.setPower(false);
    r.pedestal.state.isOperational = false;
    r.pedestal.setPower(true);
    expect(r.pedestal.runDueTimers().poweredUp).toBe(false);
    r.offset.runMs += 3000;
    expect(r.pedestal.runDueTimers().poweredUp).toBe(true);
    expect(r.pedestal.state.isOperational).toBe(true);
  });
});
