import { randomStreams } from '@klgs/equipment';
import { describe, expect, it } from 'vitest';
import { SitePower } from '../src';
import type { SitePowerSnapshot } from '../src';
import { rig } from './rig';

const CONFIG = { generatorStartMs: 10_000, batteryRunMs: 100_000, batteryChargeMs: 1_000_000 };

function site() {
  let t = 0;
  const ctx = { clock: { runMs: () => t, nowMs: () => t }, random: randomStreams(1) };
  const power = new SitePower(ctx, CONFIG);
  const run = (ms: number, stepMs = 1000) => { for (let i = 0; i < ms / stepMs; i++) { t += stepMs; power.update(); } return power; };
  const copy = (saved: SitePowerSnapshot) => { const other = new SitePower(ctx, CONFIG); other.restore(saved); return other; };
  return { power, run, copy };
}

describe('the power of the site', () => {
  it('comes from the mains by default, with a full battery', () => {
    const { power, run } = site(); run(60_000);
    expect(power).toMatchObject({ source: 'mains', isPlantPowered: true, generator: 'stopped', batteryCharge: 1 });
  });

  it('goes over the battery to the generator, and back to the mains', () => {
    const { power, run } = site(); run(1000);
    power.setFault('mains', true);
    expect(power).toMatchObject({ source: 'battery', isPlantPowered: true, generator: 'starting' });
    run(9_000); expect(power.source).toBe('battery');
    run(1_000); expect(power).toMatchObject({ source: 'generator', generator: 'running' });
    expect(power.batteryCharge).toBeCloseTo(0.9, 9);
    run(50_000); expect(power.batteryCharge).toBeCloseTo(0.95, 9);
    power.setFault('mains', false);
    expect(power).toMatchObject({ source: 'mains', generator: 'stopped' });
  });

  it('goes dark when the battery is empty and the generator does not start', () => {
    const { power, run } = site(); power.setFault('generator', true); power.setFault('mains', true);
    run(99_000); expect(power).toMatchObject({ source: 'battery', generator: 'stopped' });
    run(2_000); expect(power).toMatchObject({ source: 'none', isPlantPowered: false, batteryCharge: 0 });
    // A repaired generator starts with its delay.
    power.setFault('generator', false);
    run(9_000); expect(power.isPlantPowered).toBe(false);
    run(2_000); expect(power).toMatchObject({ source: 'generator', isPlantPowered: true });
    // It breaks again before the battery has much in it.
    power.setFault('generator', true); expect(power.source).toBe('battery');
    run(1_000); expect(power.source).toBe('none');
  });

  it('gives the same charge for long and short steps', () => {
    const [fine, coarse] = [site(), site()];
    for (const s of [fine, coarse]) s.power.setFault('mains', true);
    fine.run(40_000, 100); coarse.run(40_000, 40_000);
    expect(coarse.power.batteryCharge).toBeCloseTo(fine.power.batteryCharge, 9);
    expect(coarse.power.source).toBe('generator');
  });

  it('goes on with a starting generator after a restore from a file', () => {
    const { power, run, copy } = site(); run(1000); power.setFault('mains', true); run(4_000);
    const other = copy(JSON.parse(JSON.stringify(power.snapshot())) as SitePowerSnapshot);
    run(6_000); other.update();
    expect(other.source).toBe('generator');
    expect(other.batteryCharge).toBeCloseTo(power.batteryCharge, 9);
  });
});

describe('a station on its site power', () => {
  it('keeps the link on the battery, and loses it when the battery is empty', () => {
    const r = rig(); r.run(1000);
    r.station.power.setFault('generator', true); r.station.power.setFault('mains', true);
    expect(r.run(5000)).toMatchObject({ hasSignal: true });
    const saved = r.save(); saved.station.sitePower!.charge = 0;
    const dark = rig(saved);
    expect(dark.run(1000)).toMatchObject({ hasSignal: false, uplink: null, downlink: null });
    dark.station.power.setFault('mains', false);
    const back = dark.run(8000);
    expect(back.hasSignal).toBe(true); expect(back.uplink).not.toBeNull();
  });

  it('loads a file from before there was site power as healthy', () => {
    const r = rig(); r.run(1000);
    const saved = r.save(); delete saved.station.sitePower;
    const old = rig(saved); old.run(1000);
    expect(old.station.power.source).toBe('mains');
  });
});
