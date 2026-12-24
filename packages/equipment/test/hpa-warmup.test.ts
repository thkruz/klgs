import { describe, expect, it } from 'vitest';
import { Hpa, type HpaMemory, type HpaOptions, type HpaState } from '../src/hpa';
import { hpaRig, ON } from './hpa-rig';
import { hpaCarriers } from './rigs';

const options: HpaOptions = { warmup: { coldMs: 60_000 } };
const cold = { isPowered: false };
const enabled = { code: 'hpa.enabled-after-warmup' };

/** Powered from cold, part way into the warm-up. */
function warming(seconds = 1, state: Partial<HpaState> = cold) {
  const r = hpaRig(options, state);
  r.unit.setPower(true);
  r.seconds(seconds);
  return r;
}

describe('tube warm-up', () => {
  it('a new amplifier is warm if authored powered, cold if not', () => {
    const on = hpaRig(options);
    expect([on.unit.warmupRemainingMs, on.unit.operatingState]).toEqual([0, 'standby']);
    const off = hpaRig(options, cold);
    expect([off.unit.warmupRemainingMs, off.unit.operatingState]).toEqual([60_000, 'off']);
  });

  it('a brief interruption adds nothing, a longer one 1.5 times its length up to cold', () => {
    const r = hpaRig(options);
    r.unit.setPower(false);
    r.seconds(4.9);
    expect(r.unit.warmupRemainingMs).toBe(0);
    r.seconds(5.1);
    expect(r.unit.warmupRemainingMs).toBeCloseTo(15_000, 3);
    r.seconds(100);
    expect(r.unit.warmupRemainingMs).toBe(60_000);
  });

  it('power lost while warming keeps what was owed and adds to it', () => {
    const r = warming(40);
    r.unit.setPower(false);
    r.seconds(2);
    expect(r.unit.warmupRemainingMs).toBeCloseTo(20_000, 3);
    r.seconds(8);
    expect(r.unit.warmupRemainingMs).toBeCloseTo(35_000, 3);
    r.unit.setPower(true);
    r.seconds(1);
    expect(r.unit.warmupRemainingMs).toBeCloseTo(34_000, 3);
  });

  it('notices power written directly into the state', () => {
    const r = hpaRig(options);
    r.unit.state.isPowered = false;
    r.step();
    r.seconds(10);
    r.unit.state.isPowered = true;
    r.step();
    expect(r.unit.warmupRemainingMs).toBeGreaterThan(14_900);
    expect(r.unit.operatingState).toBe('warming');
  });

  it('a second press withdraws a request that is due but not carried out yet', () => {
    const r = warming();
    r.unit.toggleOutput();
    for (let i = 0; i < 60 * 120; i++) r.clock.step();
    expect(r.unit.warmupRemainingMs).toBe(0);
    expect(r.unit.toggleOutput()).toEqual({ code: 'hpa.enable-request-withdrawn' });
    expect(r.step(2)).toEqual([]);
    expect(r.unit.state.isHpaEnabled).toBe(false);
  });

  it('owes no more than this station needs from cold, whatever the save says', () => {
    const r = warming();
    const saved = r.unit.snapshot();
    saved.memory.warmup!.owedMs = 1e9;
    r.unit.restore(saved);
    expect(r.unit.warmupRemainingMs).toBeLessThanOrEqual(60_000);
  });

  it('a request can be withdrawn while the power is off', () => {
    const r = warming();
    expect(r.unit.withdrawEnableRequest()).toBeNull();
    r.unit.toggleOutput();
    r.unit.setPower(false);
    expect(r.unit.isEnableRequested).toBe(true);
    expect(r.unit.withdrawEnableRequest()).toEqual({ code: 'hpa.enable-request-withdrawn' });
    expect(r.unit.isEnableRequested).toBe(false);
  });

  it('makes no RF and keeps or withdraws a request', () => {
    const r = warming();
    expect(r.unit.notReadyReason).toBe('warming');
    expect(r.unit.toggleOutput()).toEqual({ code: 'hpa.enable-requested' });
    expect(r.unit.isEnableRequested).toBe(true);
    expect(r.unit.toggleOutput()).toEqual({ code: 'hpa.enable-request-withdrawn' });
    r.unit.state.isHpaEnabled = true;
    r.unit.setBackOff(5);
    expect(r.unit.outputs).toEqual([]);
    r.step();
    expect([r.unit.state.isHpaEnabled, r.unit.isEnableRequested]).toEqual([false, true]);
    expect(r.seconds(100)).toEqual([enabled]);
  });

  it('an output still enabled when power returns is switched off and requested', () => {
    const r = hpaRig(options, ON);
    r.step();
    r.unit.setPower(false);
    r.seconds(20);
    r.unit.setPower(true);
    expect([r.unit.state.isHpaEnabled, r.unit.isEnableRequested, r.unit.outputs.length]).toEqual([false, true, 0]);
  });

  it('holds no request while tripped', () => {
    const r = hpaRig({ ...options, tripDbm: 52 }, { ...ON, backOff: 3 });
    r.step(13);
    r.unit.setPower(false);
    r.seconds(20);
    r.unit.setPower(true);
    expect(r.unit.toggleOutput()).toEqual({ code: 'hpa.enable-blocked-tripped' });
    r.unit.state.isHpaEnabled = true;
    r.step();
    expect([r.unit.isEnableRequested, r.unit.state.isHpaEnabled]).toEqual([false, false]);
    expect(r.seconds(100)).toEqual([]);
    expect(r.unit.state.isHpaEnabled).toBe(false);
  });

  it('switches a requested output on at the end of the warm-up', () => {
    const r = warming();
    r.unit.toggleOutput();
    expect(r.seconds(58)).toEqual([]);
    expect(r.seconds(2)).toEqual([enabled]);
    expect([r.unit.operatingState, r.unit.isEnableRequested, r.unit.notReadyReason]).toEqual(['transmit', false, null]);
    expect(r.unit.outputs).toHaveLength(1);
  });

  it('keeps a request while power is off', () => {
    const r = warming();
    r.unit.toggleOutput();
    r.unit.setPower(false);
    expect(r.seconds(100)).toEqual([]);
    expect(r.unit.isEnableRequested).toBe(true);
    expect(r.unit.notReadyReason).toBe('unpowered');
    r.unit.setPower(true);
    expect(r.seconds(61)).toEqual([enabled]);
  });

  it('follows the BUC: power sequencing comes before the heater', () => {
    const r = hpaRig(options);
    r.step();
    r.input.isBucPowered = false;
    r.step();
    r.seconds(10);
    expect(r.unit.warmupRemainingMs).toBeCloseTo(15_000, 6);
  });
});

const all: HpaOptions = { limitDbm: 50, tripDbm: 52, warmup: { coldMs: 2000, briefInterruptionMs: 100 } };
type Rig = ReturnType<typeof hpaRig>;

/** Runs on with and without a save in the middle. */
function compare(setup: (r: Rig) => void, steps: number) {
  const run = (isSaved: boolean) => {
    const r = hpaRig(all, { backOff: 3 });
    setup(r);
    let unit = r.unit;
    if (isSaved) {
      const saved = JSON.parse(JSON.stringify(unit.snapshot()));
      unit = new Hpa(r.ctx, saved.state, saved.memory, all);
    }
    const seen: unknown[] = [];
    for (let i = 0; i < steps; i++) {
      r.clock.step();
      const events = unit.update(r.input);
      const readings = [unit.operatingState, unit.warmupRemainingMs, unit.isEnableRequested, unit.isLimiting, unit.trip, unit.notReadyReason];
      seen.push(JSON.parse(JSON.stringify([events, readings, unit.conditions(), unit.outputs, unit.snapshot()])));
    }
    return seen;
  };
  return { saved: run(true), unsaved: run(false) };
}

describe('save and restore with protection', () => {
  const powerFromCold = (r: Rig) => {
    r.unit.state.isPowered = false;
    r.step();
    r.seconds(3);
  };
  const limited = (r: Rig) => {
    r.unit.toggleOutput();
    r.seconds(1);
  };
  const tripped = (r: Rig) => {
    r.unit.setLimiterFailed(true);
    r.unit.toggleOutput();
    r.step(20);
  };

  it.each<[string, (r: Rig) => void]>([
    ['cold', powerFromCold],
    ['warming with a request', (r) => (powerFromCold(r), r.unit.setPower(true), r.unit.toggleOutput(), r.seconds(1))],
    ['standby', (r) => r.seconds(1)],
    ['transmitting and limiting', limited],
    ['counting toward a trip', (r) => (r.unit.setLimiterFailed(true), r.unit.toggleOutput(), r.step(6))],
    ['tripped', tripped],
  ])('%s continues like the unsaved one', (_name, setup) => {
    const { saved, unsaved } = compare(setup, 150);
    expect(saved).toEqual(unsaved);
  });

  it('restores before every step do not delay the trip', () => {
    const tripStep = (isRestored: boolean) => {
      const r = hpaRig(all, { backOff: 3 });
      r.unit.setLimiterFailed(true);
      r.unit.toggleOutput();
      for (let i = 0; i < 30; i++) {
        if (isRestored) r.unit.restore(r.unit.snapshot());
        if (r.step().length > 0) return i;
      }
      return null;
    };
    expect(tripStep(false)).toBe(12);
    expect(tripStep(true)).toBe(12);
  });

  it('loads a snapshot without the fields: no trip, and warm only if powered', () => {
    for (const isPowered of [true, false]) {
      const r = hpaRig(all, { isPowered });
      const { limiter, trip, warmup, ...memory }: HpaMemory = r.unit.snapshot().memory;
      expect([limiter, trip, warmup].every(Boolean)).toBe(true);
      const unit = new Hpa(r.ctx, r.unit.state, memory, all);
      expect([unit.trip, unit.warmupRemainingMs]).toEqual([null, isPowered ? 0 : 2000]);
      r.unit.restore({ state: unit.state, memory });
      expect(r.unit.snapshot()).toEqual(unit.snapshot());
    }
  });

  it('keeps the settings through a restore', () => {
    const r = hpaRig(all, ON);
    const plain = hpaRig({}, { ...ON, backOff: 3 });
    plain.input.carriers = hpaCarriers(1, 0);
    plain.step();
    r.unit.restore(plain.unit.snapshot());
    r.step();
    expect(r.unit.state.outputPower).toBeCloseTo(50, 6);
  });
});
