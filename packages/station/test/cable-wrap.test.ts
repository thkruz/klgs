import { describe, expect, it } from 'vitest';
import { Pedestal } from '@klgs/equipment';
import { planAzimuthTurn, unwrapAzimuth, S_BAND_LEO_STATION, withoutFading } from '../src';
import type { GroundStationConfig } from '../src';
import { findRise, findSet } from '../src/cable-wrap';
import { rig, T0 } from './rig';

const CODE = 'pedestal.pass-beyond-travel';
const PASS_MS = 300_000;
const AOS = T0 + 1_800_000;
const STEADY = withoutFading(S_BAND_LEO_STATION);
const wrap = (az: number) => ((az % 360) + 360) % 360;

/** One pass: the azimuth goes from `fromDeg` to `toDeg`, which may be outside 0 to 360, while the craft is up. */
const pass = (fromDeg: number, toDeg: number, aosMs = AOS) => (utcMs: number) => {
  const part = (utcMs - aosMs) / PASS_MS;
  return { azDeg: wrap(fromDeg + (toDeg - fromDeg) * Math.max(0, Math.min(1, part))), elDeg: part > 0 && part < 1 ? 45 * Math.sin(Math.PI * part) + 0.001 : -5 };
};

const travel = (min: number, max: number): GroundStationConfig => ({ ...STEADY, pedestal: { ...STEADY.pedestal, azRangeDeg: [min, max] } });
const narrow = travel(0, 360);

/** A station with its dish on the track of `predict`, wound to `azDeg` if that is given. */
function start(predict: ReturnType<typeof pass>, azDeg?: number, config?: GroundStationConfig) {
  const r = rig(undefined, config);
  const input = { predict, target: null };
  r.update(input);
  if (azDeg !== undefined) r.station.pedestal.placeAt({ azDeg });
  let utcMs = T0;
  /** Runs to a time in steps of `stepMs`, and returns the largest jump of the commanded azimuth while the craft was up. */
  const to = (endMs: number, stepMs = 5000, on = r) => {
    let jumpDeg = 0, before = on.station.pedestal.state.targetAzimuthDeg;
    while (utcMs < endMs) {
      utcMs += stepMs;
      on.jump(stepMs, input);
      const now = on.station.pedestal.state.targetAzimuthDeg;
      if (predict(utcMs).elDeg > 0 && predict(utcMs - stepMs).elDeg > 0) jumpDeg = Math.max(jumpDeg, Math.abs(now - before));
      before = now;
    }
    return jumpDeg;
  };
  const dish = () => r.station.equipmentView().dish;
  return { ...r, input, to, dish, state: () => r.station.pedestal.state };
}

describe('pass search limits', () => {
  it('includes a set at exactly two hours', () => {
    const end = T0 + 2 * 3_600_000;
    expect(findSet((t) => ({ azDeg: 0, elDeg: t < end ? 1 : 0 }), T0)).toBe(end);
  });

  it('includes a rise at exactly 24 hours', () => {
    const end = T0 + 24 * 3_600_000;
    expect(findRise((t) => ({ azDeg: 0, elDeg: t < end ? 0 : 1 }), T0)).toBe(end);
  });
});

describe('the turn for one pass', () => {
  const path = (...azimuths: number[]) => azimuths.map((azDeg) => ({ azDeg, elDeg: 10 }));

  it('unwraps a path across north both ways', () => {
    expect(unwrapAzimuth([340, 355, 10, 30])).toEqual([340, 355, 370, 390]);
    expect(unwrapAzimuth([30, 10, 355, 340])).toEqual([30, 10, -5, -20]);
  });

  it('takes the fitting turn that is nearest to the dish', () => {
    expect(planAzimuthTurn(path(340, 0, 30), [-180, 540], 300)).toEqual({ fits: true, turnDeg: 0 });
    expect(planAzimuthTurn(path(340, 0, 30), [-180, 540], 10)).toEqual({ fits: true, turnDeg: -360 });
    expect(planAzimuthTurn(path(30, 0, 340), [-180, 540], 500)).toEqual({ fits: true, turnDeg: 360 });
    // Only one turn fits, however far it is.
    expect(planAzimuthTurn(path(120, 180, 240), [-180, 540], 480)).toEqual({ fits: true, turnDeg: 0 });
  });

  it('refuses a path that no turn holds', () => {
    const plan = planAzimuthTurn(path(330, 0, 30), [0, 360], 0);
    expect(plan.fits).toBe(false);
    expect(!plan.fits && plan.reason).toContain('60 deg');
  });
});

describe('a pass planned ahead', () => {
  it('unwinds in the middle of the pass without a plan', () => {
    const predict = pass(120, 240);
    const pedestal = new Pedestal({ clock: { runMs: () => 0, nowMs: () => 0 }, random: { next: () => 0 } as never }, {}, {
      state: { trackingMode: 'program-track', targetId: 'craft', azimuthDeg: 480, targetAzimuthDeg: 480 },
    });
    let jumps = 0;
    for (let t = AOS; t < AOS + PASS_MS; t += 500) {
      const before = pedestal.state.targetAzimuthDeg;
      pedestal.update({ prediction: predict(t), beamwidthDeg: 2, patternLossDb: () => 0, frameMs: 500 });
      if (Math.abs(pedestal.state.targetAzimuthDeg - before) > 300) jumps++;
    }
    expect(jumps).toBe(1);
  });

  it('takes the other turn before the pass, early enough to be there at the rise', () => {
    const s = start(pass(120, 240), 480);
    // Long before the pass nothing is changed.
    s.to(AOS - 600_000);
    expect(s.state().azimuthDeg).toBeCloseTo(480, 3);
    s.to(AOS);
    expect(s.state().azimuthDeg).toBeCloseTo(120, 1);
    expect(s.to(AOS + PASS_MS - 1000)).toBeLessThan(5);
    expect(s.state().azimuthDeg).toBeCloseTo(240, 0);
    expect(s.dish().conditions).not.toContain(CODE);
  });

  it.each([['east', 330, 390, -45, 375, 300, 30], ['west', 30, -30, -15, 405, 60, 330]])(
    'keeps a pass over north to the %s on one turn', (_, from, toDeg, min, max, wound, end) => {
      // The turn nearest to the dish ends past the travel here.
      const s = start(pass(from, toDeg), wound, travel(min, max));
      s.to(AOS);
      expect(s.to(AOS + PASS_MS - 1000)).toBeLessThan(5);
      expect(s.state().azimuthDeg).toBeCloseTo(end, 0);
    });

  it('says before the pass that it does not fit, and does not start it', () => {
    const s = start(pass(330, 390), undefined, narrow);
    s.to(AOS - 900_000);
    expect(s.dish().conditions).toContain(CODE);
    // The dish follows as before until it would start to the pass.
    expect(s.state().azimuthDeg).toBeCloseTo(330, 3);
    s.to(AOS + PASS_MS / 2);
    expect(s.state()).toMatchObject({ azimuthDeg: 330, elevationDeg: 0 });
    expect(s.dish().conditions).toContain(CODE);
    s.to(AOS + PASS_MS + 200_000);
    expect(s.dish().conditions).not.toContain(CODE);
    expect(s.state().azimuthDeg).toBeCloseTo(30, 3);
  });

  it('does not refuse a pass that passes the end of the travel only after the set', () => {
    // At the set it is at 359.5 degrees, and it goes on past north. The length is off the 10 s step of the path.
    const lengthMs = PASS_MS - 6000;
    const predict = (utcMs: number) => {
      const part = (utcMs - AOS) / lengthMs;
      return { azDeg: wrap(300 + 59.5 * Math.max(0, part)), elDeg: part > 0 && part < 1 ? 45 * Math.sin(Math.PI * part) + 0.001 : -5 };
    };
    const s = start(predict, undefined, narrow);
    expect(s.dish().conditions).not.toContain(CODE);
    s.to(AOS + lengthMs - 4000);
    expect(s.state().azimuthDeg).toBeGreaterThan(355);
    expect(s.dish().conditions).not.toContain(CODE);
  });

  it('plans nothing with a continuous travel', () => {
    const s = start(pass(330, 390), undefined, { ...narrow, pedestal: { ...narrow.pedestal, azContinuous: true } });
    s.to(AOS + PASS_MS / 2);
    expect(s.dish().conditions).not.toContain(CODE);
    expect(s.state().elevationDeg).toBeGreaterThan(30);
  });

  it('tracks a target that never sets as without a plan', () => {
    const still = () => ({ azDeg: 181, elDeg: 30 });
    const s = start(still, undefined, narrow);
    s.to(3 * 3_600_000 + T0, 5000);
    expect(s.state()).toMatchObject({ azimuthDeg: 181, elevationDeg: 30 });
    expect(s.dish().conditions).not.toContain(CODE);
  });

  it('takes a prediction that starts in the middle of a pass', () => {
    // At the first prediction the craft is up, past north: the rest of the pass fits on the turn it is on.
    const s = start(pass(330, 390, T0 - 200_000), undefined, narrow);
    expect(s.state().azimuthDeg).toBeCloseTo(10, 0);
    expect(s.to(T0 + 60_000)).toBeLessThan(5);
    // One that does not fit is tracked as far as the travel goes, not refused.
    const t = start(pass(330, 390, T0 - 100_000), undefined, narrow);
    expect(t.state().elevationDeg).toBeGreaterThan(30);
    expect(t.dish().conditions).not.toContain(CODE);
  });

  it('does not move a stowed dish, and takes its turn when the dish is sent back', () => {
    const s = start(pass(120, 240), 480);
    s.station.setDishMode('stow');
    s.to(AOS - 10_000);
    expect(s.state()).toMatchObject({ azimuthDeg: 480, elevationDeg: 90 });
    s.station.setDishMode('track');
    s.to(AOS + PASS_MS / 2);
    expect(s.state().azimuthDeg).toBeCloseTo(180, 0);
  });

  it.each([['faulted', (s: ReturnType<typeof start>) => s.station.setFault('pedestal', true)], ['without power', (s: ReturnType<typeof start>) => s.station.power.setFault('mains', true)]])(
    'does not move a dish that is %s', (name, breakIt) => {
      const s = start(pass(120, 240), 480, name === 'faulted' ? undefined : { ...STEADY, sitePower: undefined });
      breakIt(s);
      const azDeg = s.state().azimuthDeg;
      s.to(AOS + PASS_MS / 2, 5000, { ...s, jump: (ms) => s.jump(ms, { ...s.input, isPlantPowered: name === 'faulted' }) });
      expect(s.state().azimuthDeg).toBe(azDeg);
    });

  it('plans again after a restore, from a file without the new field', () => {
    const s = start(pass(120, 240), 480);
    s.to(AOS - 150_000);
    const saved = s.save();
    expect(saved.station.mount).not.toHaveProperty('refusedPass');
    const back = rig(saved);
    s.to(AOS + PASS_MS / 2, 5000, back);
    expect(back.station.pedestal.state.azimuthDeg).toBeCloseTo(180, 0);
  });

  it('does not start a refused pass in the middle after a restart or a change of the clock', () => {
    const s = start(pass(330, 390), undefined, narrow);
    s.to(AOS + 60_000);
    const back = rig(s.save(), narrow);
    s.to(AOS + 120_000, 5000, back);
    back.station.clockChanged();
    s.to(AOS + PASS_MS / 2, 5000, back);
    expect(back.station.pedestal.state).toMatchObject({ azimuthDeg: 330, elevationDeg: 0 });
    expect(back.station.equipmentView().dish.conditions).toContain(CODE);
  });

  it('goes to the turn nearest to the craft when it is sent back in the middle of a pass', () => {
    const s = start(pass(10, 170), 200);
    s.station.setDishMode('stow');
    s.to(AOS + PASS_MS * 0.8);
    s.station.setDishMode('track');
    s.to(AOS + PASS_MS * 0.9);
    // 154 degrees now. The same track one turn up, 514, starts nearer to where the dish is but is far away.
    expect(s.state().azimuthDeg).toBeCloseTo(154, 0);
  });

  it('keeps a refused pass refused when its prediction moves a little', () => {
    const s = start(pass(330, 390), undefined, narrow);
    s.to(AOS + 60_000);
    s.input.predict = pass(330.001, 390.001, AOS + 2000);
    s.to(AOS + PASS_MS * 0.8);
    expect(s.state()).toMatchObject({ azimuthDeg: 330, elevationDeg: 0 });
    expect(s.dish().conditions).toContain(CODE);
  });

  it('starts another pass that fits, at once, when the prediction is replaced in a refused one', () => {
    const s = start(pass(330, 390), undefined, narrow);
    s.to(AOS + 60_000);
    const back = rig(s.save(), narrow);
    for (const on of [s, back]) {
      on.jump(5000, { ...s.input, predict: pass(200, 260) });
      expect(on.station.equipmentView().dish.conditions).not.toContain(CODE);
      on.jump(5000, { ...s.input, predict: pass(200, 260) });
      expect(on.station.pedestal.state.targetElevationDeg).toBeGreaterThan(5);
    }
  });

  it('plans again when only the coming pass changes', () => {
    const s = start(pass(330, 390), undefined, narrow);
    s.to(T0 + 60_000);
    expect(s.dish().conditions).toContain(CODE);
    // The same direction before the rise, and then a shorter turn.
    s.input.predict = pass(330, 350);
    s.to(T0 + 70_000);
    expect(s.dish().conditions).not.toContain(CODE);
  });

  it('drops the refusal with the prediction', () => {
    const s = start(pass(330, 390), undefined, narrow);
    expect(s.dish().conditions).toContain(CODE);
    s.jump(5000, { predict: null, target: null });
    expect(s.dish().conditions).not.toContain(CODE);
  });

  it('is on its way from stow until a refused pass is over', () => {
    const s = start(pass(330, 390), undefined, narrow);
    s.station.setDishMode('stow');
    s.to(AOS + 60_000);
    s.station.setDishMode('track');
    s.to(AOS + 120_000);
    expect(s.state().elevationDeg).toBe(90);
    expect(s.station.equipmentView().transmit.conditions).toContain('transmit.dish-stow');
    s.to(AOS + PASS_MS + 300_000);
    expect(s.station.equipmentView().transmit.conditions).not.toContain('transmit.dish-stow');
  });

  it('tracks a pass that fits soon after a refused one', () => {
    const next = AOS + PASS_MS + 60_000;
    const both = (utcMs: number) => (utcMs < next - 30_000 ? pass(330, 390)(utcMs) : pass(40, 100, next)(utcMs));
    const s = start(both, undefined, narrow);
    s.to(next + PASS_MS / 2);
    expect(s.state().azimuthDeg).toBeCloseTo(70, 0);
    expect(s.state().elevationDeg).toBeGreaterThan(40);
  });

  it('plans again after a jump of the clock, ahead and back', () => {
    const s = start(pass(330, 390), undefined, travel(-45, 375));
    // Into the pass at 336 degrees: the rest of it fits only a turn down.
    s.jump(AOS - T0 + 30_000, s.input);
    expect(s.state().azimuthDeg).toBeCloseTo(-24, 0);
    s.jump(-600_000, s.input);
    s.jump(600_000, s.input);
    expect(s.state().azimuthDeg).toBeCloseTo(-24, 0);
  });

  it.each([6000, 30_000])('takes its turn when an update is %i ms of mission time', (stepMs) => {
    const s = start(pass(330, 390), 300, travel(-45, 375));
    s.to(AOS + 30_000, stepMs);
    expect(s.state().azimuthDeg).toBeLessThan(0);
    expect(s.to(AOS + PASS_MS - stepMs, stepMs)).toBeLessThan(60 * (stepMs / PASS_MS) + 5);
  });

  it('plans once for a pass, not at each update', () => {
    let calls = 0;
    const predict = pass(120, 240);
    const s = start((utcMs) => { calls++; return predict(utcMs); });
    s.to(T0 + 10_000, 500);
    calls = 0;
    s.to(T0 + 20_000, 500);
    // For each of the 20 updates: two to check the plan, one for the step of the servo, two by this test. A plan takes hundreds.
    expect(calls).toBeLessThanOrEqual(100);
  });
});
