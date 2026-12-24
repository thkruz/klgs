import { describe, expect, it } from 'vitest';
import { Buc, Gpsdo, Hpa, randomStreams, SimulationClock } from '../src/index';
import type { BucInput, HpaInput } from '../src/index';

function rig() {
  const clock = new SimulationClock();
  return { ctx: { clock, random: randomStreams(7) } };
}
const bucInput = (hasSupply?: boolean): BucInput => ({
  carriers: [], cableLossDb: 0, reference: { isPresent: true, isWarmedUp: true, fractionalFrequencyError: 0 }, ...(hasSupply !== undefined && { hasSupply }),
});
const hpaInput = (o: Partial<HpaInput> = {}): HpaInput => ({ carriers: [], cableLossDb: 0, isBucPowered: true, isBucMuted: false, isBucLoopback: false, ...o });

describe('a lost supply', () => {
  it('makes the up-converter dead with its switch where it was', () => {
    const { ctx } = rig(), buc = new Buc(ctx);
    buc.update(bucInput(false));
    expect(buc.state).toMatchObject({ isPowered: false, isExtRefLocked: false }); expect(buc.hasSupply).toBe(false); expect(buc.isSwitchedOn).toBe(true);
    buc.update(bucInput());
    expect(buc.state.isPowered).toBe(true); expect(buc.hasSupply).toBe(true);
  });

  it('keeps what the operator does to the switch meanwhile', () => {
    const { ctx } = rig(), buc = new Buc(ctx), hpa = new Hpa(ctx), gpsdo = new Gpsdo(ctx);
    buc.update(bucInput(false)); hpa.update(hpaInput({ hasSupply: false })); gpsdo.update({ disturbance: null, hasSupply: false });
    for (const unit of [buc, hpa, gpsdo]) { unit.setPower(false); unit.setPower(true); unit.setPower(false); expect(unit.state.isPowered).toBe(false); }
    buc.update(bucInput()); hpa.update(hpaInput()); gpsdo.update({ disturbance: null });
    for (const unit of [buc, hpa, gpsdo]) { expect(unit.state.isPowered).toBe(false); expect(unit.isSwitchedOn).toBe(false); }
  });

  it('is a condition of a unit that is switched on, and only then', () => {
    const { ctx } = rig(), buc = new Buc(ctx), hpa = new Hpa(ctx), gpsdo = new Gpsdo(ctx);
    const codes = () => [buc, hpa, gpsdo].flatMap((unit) => unit.conditions().map((c) => c.code)).filter((code) => code.endsWith('.no-supply'));
    expect(codes()).toEqual([]);
    for (const unit of [buc, hpa, gpsdo]) unit.setSupply(false);
    expect(codes()).toEqual(['buc.no-supply', 'hpa.no-supply', 'gpsdo.no-supply']);
    for (const unit of [buc, hpa, gpsdo]) unit.setPower(false);
    expect(codes()).toEqual([]);
    for (const unit of [buc, hpa, gpsdo]) { unit.setPower(true); unit.setSupply(true); }
    expect(codes()).toEqual([]);
  });

  it('is in the snapshot', () => {
    const { ctx } = rig(), buc = new Buc(ctx), hpa = new Hpa(ctx), gpsdo = new Gpsdo(ctx);
    for (const unit of [buc, hpa, gpsdo]) unit.setSupply(false);
    const next = [new Buc(ctx), new Hpa(ctx), new Gpsdo(ctx)] as const;
    next[0].restore(buc.snapshot()); next[1].restore(hpa.snapshot()); next[2].restore(gpsdo.snapshot());
    for (const unit of next) { expect(unit.hasSupply).toBe(false); expect(unit.isSwitchedOn).toBe(true); unit.setSupply(true); expect(unit.state.isPowered).toBe(true); }
  });

  it('starts the reference again by itself, with a new warm-up', () => {
    const { ctx } = rig(), gpsdo = new Gpsdo(ctx);
    gpsdo.update({ disturbance: null, hasSupply: false });
    expect(gpsdo.outputs).toMatchObject({ isPresent: false, condition: 'off' });
    gpsdo.beginStep({ disturbance: null });
    expect(gpsdo.outputs).toMatchObject({ isPresent: true, isWarmedUp: false }); expect(gpsdo.state.warmupTimeRemaining).toBeGreaterThan(0);
  });

  it('cools the amplifier, also when nothing steps it meanwhile', () => {
    const { ctx } = rig(), hpa = new Hpa(ctx, undefined, undefined, { warmup: { coldMs: 60_000 } });
    hpa.update(hpaInput());
    hpa.setSupply(false);
    for (let i = 0; i < 20 * 60; i++) ctx.clock.step();
    hpa.setSupply(true);
    expect(hpa.warmupRemainingMs).toBeCloseTo(30_000, -2);
    hpa.update(hpaInput());
    expect(hpa.warmupRemainingMs).toBeCloseTo(30_000, -2);
  });

  it('of both units lets the amplifier come back, and of the up-converter alone switches it off', () => {
    const { ctx } = rig(), hpa = new Hpa(ctx);
    hpa.update(hpaInput({ hasSupply: false, isBucPowered: false })); hpa.update(hpaInput());
    expect(hpa.state.isPowered).toBe(true);
    hpa.update(hpaInput({ isBucPowered: false })); hpa.update(hpaInput());
    expect(hpa.state.isPowered).toBe(false); expect(hpa.isSwitchedOn).toBe(false);
  });
});
