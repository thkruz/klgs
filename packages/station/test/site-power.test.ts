import { randomStreams } from '@klgs/equipment';
import { describe, expect, it } from 'vitest';
import { SitePower } from '../src';
import type { SitePowerConfig, SitePowerSnapshot } from '../src';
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

describe('the loads behind the UPS', () => {
  const LOADS = [{ name: 'amplifier', draw: 3 }, { name: 'racks', draw: 1 }];

  function loaded(config: SitePowerConfig = { ...CONFIG, loads: LOADS }) {
    let t = 0;
    const power = new SitePower({ clock: { runMs: () => t, nowMs: () => t }, random: randomStreams(1) }, config);
    const pass = (ms: number) => { t += ms; power.update(); };
    power.setFault('generator', true); power.setFault('mains', true);
    return { power, pass, at: (ms: number) => { t += ms; } };
  }

  it('drain the battery as one with all on, and more slowly with each one shed', () => {
    const { power, pass } = loaded();
    pass(10_000); expect(power.batteryCharge).toBeCloseTo(0.9, 9);
    expect(power.setLoad('amplifier', false)).toBe(true);
    expect(power.loads).toEqual([{ name: 'amplifier', on: false }, { name: 'racks', on: true }]);
    pass(40_000); expect(power.batteryCharge).toBeCloseTo(0.8, 9);
    power.setLoad('racks', false); pass(100_000); expect(power.batteryCharge).toBeCloseTo(0.8, 9);
    power.setLoad('amplifier', true); pass(20_000); expect(power.batteryCharge).toBeCloseTo(0.65, 9);
  });

  it('counts the time before a change on the loads of that time', () => {
    const { power, at } = loaded();
    at(10_000); power.setLoad('amplifier', false);
    expect(power.batteryCharge).toBeCloseTo(0.9, 9);
  });

  it('keeps a shed load over a restart, and loads a file without any as all on', () => {
    const { power } = loaded(); power.setLoad('racks', false);
    const saved = JSON.parse(JSON.stringify(power.snapshot())) as SitePowerSnapshot;
    const other = loaded().power; other.restore(saved);
    expect(other.loads).toEqual(power.loads);
    delete saved.shed; other.restore(saved);
    expect(other.loads.every((l) => l.on)).toBe(true);
  });

  it('are none at a site with one combined load', () => {
    const { power } = loaded(CONFIG);
    expect(power.loads).toEqual([]);
    expect(power.setLoad('racks', false)).toBe(false);
    expect(power.snapshot()).not.toHaveProperty('shed');
  });

  it('drain the battery with what stays on, also with every load shed', () => {
    const { power, pass } = loaded({ ...CONFIG, loads: LOADS, baseDraw: 4 });
    pass(10_000); expect(power.batteryCharge).toBeCloseTo(0.9, 9);
    power.setLoad('amplifier', false); power.setLoad('racks', false);
    pass(20_000); expect(power.batteryCharge).toBeCloseTo(0.8, 9);
    for (const baseDraw of [-1, Infinity]) expect(() => loaded({ ...CONFIG, baseDraw })).toThrow(RangeError);
  });

  it('need different names and a draw above 0', () => {
    for (const loads of [[{ name: '', draw: 1 }], [{ name: 'a', draw: 0 }], [{ name: 'a', draw: 1 }, { name: 'a', draw: 2 }]]) {
      expect(() => loaded({ ...CONFIG, loads })).toThrow(RangeError);
    }
  });

  it('show in the view of the station only where the site has them', () => {
    const { sitePower: _sitePower, ...base } = rig().station.config;
    expect(rig(undefined, base).station.equipmentView().power).not.toHaveProperty('loads');
    const r = rig(undefined, { ...base, sitePower: { ...CONFIG, loads: LOADS } });
    r.station.power.setLoad('racks', false);
    expect(r.station.equipmentView().power.loads).toEqual([{ name: 'amplifier', on: true }, { name: 'racks', on: false }]);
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
