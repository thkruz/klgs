import { describe, expect, it } from 'vitest';
import { observeStation, readResources } from '../src';
import type { GroundStation } from '../src';
import { direction, rig, T0 } from './rig';

const INHIBIT = 'transmit.dish-stow';
const alone = { predict: null, target: null };
const xmit = (station: GroundStation) => readResources(observeStation(station)).find((r) => r.name.type === 'Ccsds401SpaceLinkCarrierXmit')!;
const isInhibited = (station: GroundStation) => station.equipmentView().transmit.conditions.includes(INHIBIT);
function running() {
  const r = rig();
  r.run(5000);
  return r;
}
const switches = (station: GroundStation) => {
  const { converter, amplifier } = station.equipmentView().transmit;
  return [converter.switchedOn, converter.muted, amplifier.switchedOn, amplifier.outputEnabled];
};

describe('the dish without a spacecraft', () => {
  it('goes to stow, although there is no prediction', () => {
    const { station, run } = running();
    expect(station.setDishMode('stow')).toBe(true);
    run(5000, alone);
    expect(station.equipmentView().dish).toMatchObject({ mode: 'stow', moving: true });
    run(60_000, alone);
    expect(station.equipmentView().dish).toMatchObject({ mode: 'stow', moving: false, elDeg: expect.closeTo(90, 1) });
  });

  it('comes back to the track of a prediction, and radiates only when it is there', () => {
    const { station, run } = running();
    station.setDishMode('stow'); run(60_000, alone);
    station.setDishMode('track');
    const onWay = run(3000, { target: null });
    expect(onWay.dish.elDeg).toBeGreaterThan(45); expect(isInhibited(station)).toBe(true);
    const back = run(60_000, { target: null });
    expect(back.dish.elDeg).toBeCloseTo(40, 1); expect(isInhibited(station)).toBe(false);
  });

  it('is not held for a track that does not exist', () => {
    const { station, run } = running();
    station.setDishMode('stow'); run(60_000, alone);
    station.setDishMode('track'); run(5000, alone);
    expect(station.equipmentView().dish).toMatchObject({ mode: 'track', elDeg: expect.closeTo(90, 1) });
    expect(isInhibited(station)).toBe(false);
  });

  it('without power does not go to the first prediction', () => {
    const { station, run } = rig();
    station.power.setLoad('Dish drive', false); run(1000, alone);
    expect(run(20_000, { target: null }).dish.elDeg).toBeCloseTo(90, 1);
    station.power.setLoad('Dish drive', true);
    expect(run(90_000, { target: null }).dish.elDeg).toBeCloseTo(40, 1);
  });
});

describe('the dish with a fast mission clock, 15 s between two updates', () => {
  it('stays where it is without power', () => {
    const { station, run, jump } = running(); const { azDeg } = run(100).dish;
    station.power.setLoad('Dish drive', false);
    for (let i = 0; i < 20; i++) jump(15_000);
    expect(run(0).dish.azDeg).toBeCloseTo(azDeg, 0);
  });

  it('gets to stow, and back to the track', () => {
    const { station, jump } = running();
    station.setDishMode('stow'); for (let i = 0; i < 5; i++) jump(15_000);
    expect(station.equipmentView().dish).toMatchObject({ mode: 'stow', elDeg: expect.closeTo(90, 1) });
    station.setDishMode('track'); for (let i = 0; i < 5; i++) jump(15_000);
    expect(station.equipmentView().dish.elDeg).toBeCloseTo(40, 1); expect(isInhibited(station)).toBe(false);
  });
});

describe('the transmitter while the dish is away for stow', () => {
  it('radiates nothing on the way to stow, at stow and on the way back, with the switches as they were', () => {
    const { station, run } = running();
    const before = switches(station);
    expect(run(100).uplink).not.toBeNull(); expect(isInhibited(station)).toBe(false);
    station.setDishMode('stow');
    // Before the dish has moved.
    expect(run(0).uplink).toBeNull();
    for (const ms of [2000, 60_000]) {
      expect(run(ms).uplink).toBeNull();
      expect(station.equipmentView().transmit.amplifier.outputDbm).toBeNull();
      expect(xmit(station)).toMatchObject({ stat: 'configured', conditions: expect.arrayContaining([INHIBIT]) });
      expect(switches(station)).toEqual(before);
    }
    station.setDishMode('track');
    expect(run(3000).uplink).toBeNull(); expect(xmit(station).stat).toBe('configured');
    expect(run(60_000).uplink).not.toBeNull();
    expect(xmit(station)).toMatchObject({ stat: 'operational' }); expect(isInhibited(station)).toBe(false);
  });

  it('stays inhibited while the dish cannot get back: no power for the drive, or a broken control unit', () => {
    for (const stop of [(s: GroundStation) => s.power.setLoad('Dish drive', false), (s: GroundStation) => s.setFault('pedestal', true)]) {
      const { station, run } = running();
      station.setDishMode('stow'); run(60_000);
      station.setDishMode('track'); run(2000);
      stop(station); run(60_000);
      expect(isInhibited(station)).toBe(true);
    }
  });

  it('keeps the inhibit over a restart on the way back', () => {
    const r = running();
    r.station.setDishMode('stow'); r.run(60_000);
    r.station.setDishMode('track'); r.run(2000);
    const other = rig(r.save());
    expect(other.run(500).uplink).toBeNull(); expect(isInhibited(other.station)).toBe(true);
    expect(other.run(60_000).uplink).not.toBeNull();
  });

  it('restores a file from before the return was kept as not inhibited on the track', () => {
    const r = running();
    const saved = r.save(); delete saved.station.mount.isLeavingStow;
    const other = rig(saved);
    expect(isInhibited(other.station)).toBe(false);
    expect(other.run(1000).uplink).not.toBeNull(); expect(isInhibited(other.station)).toBe(false);
  });

  it('inhibits nothing in normal tracking, also in a fast pass and after a jump of the clock', () => {
    const { station, run } = running();
    // 3 degrees each second in azimuth and 0.5 in elevation.
    const fast = (utcMs: number) => ({ azDeg: 100 + ((utcMs - T0 - 5000) * 3) / 1000, elDeg: 20 + ((utcMs - T0 - 5000) * 0.5) / 1000 });
    for (let i = 0; i < 100; i++) {
      run(1000, { predict: fast, target: null });
      expect(isInhibited(station), `${i} s`).toBe(false);
    }
    expect(station.setDishMode('track')).toBe(true);
    run(100, { predict: fast, target: null });
    expect(isInhibited(station)).toBe(false);
    run(100, { predict: direction });
    expect(isInhibited(station)).toBe(false);
  });
});
