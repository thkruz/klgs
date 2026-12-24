import { describe, expect, it } from 'vitest';
import { STATION_FAULTS } from '../src';
import { direction, rig, T0 } from './rig';

const throughFile = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

describe('the operator at the station', () => {
  it('sees a healthy station on track that sends', () => {
    const { station, run } = rig(); run(5000);
    expect(station.equipmentView()).toMatchObject({
      transmit: {
        converter: { switchedOn: true, powered: true, referenceLocked: true, muted: false },
        amplifier: { switchedOn: true, powered: true, outputEnabled: true }, conditions: [],
      },
      power: { source: 'mains', mainsAvailable: true, generator: 'stopped', batteryPercent: 100, equipmentPowered: true },
      dish: { mode: 'track', conditions: [] }, rain: { rateMmH: 0, totalMm: 0 },
    });
    expect(station.equipmentView().transmit.amplifier.outputDbm).toBeCloseTo(40.5, 1);
    expect(station.truthView()).toEqual({ faults: [], rainRateMmH: 0, rainPending: false });
  });

  it('mutes and unmutes the converter', () => {
    const { station, run } = rig(); run(1000);
    station.setSwitch('mute', true); expect(run(1000).uplink).toBeNull();
    expect(station.equipmentView().transmit).toMatchObject({ converter: { muted: true, powered: true }, amplifier: { powered: true, outputDbm: null } });
    station.setSwitch('mute', false); expect(run(1000).uplink).not.toBeNull();
  });

  it('cannot start the amplifier without the converter', () => {
    const { station, run } = rig(); run(1000);
    station.setSwitch('buc', false); run(1000);
    expect(station.equipmentView().transmit.amplifier.powered).toBe(false);
    expect(station.setSwitch('hpa', true)).toBe(false);
    expect(station.setSwitch('buc', true)).toBe(true); expect(station.setSwitch('hpa', true)).toBe(true);
    // The converter locks to its reference within 5 s.
    expect(run(7000).uplink).not.toBeNull();
  });

  it('stows the dish and returns it to the track', () => {
    const { station, run } = rig(); run(1000);
    expect(station.setDishMode('stow')).toBe(true);
    const parked = run(60_000);
    expect(parked.dish.elDeg).toBeCloseTo(90, 1); expect(parked.hasSignal).toBe(false);
    expect(station.equipmentView().dish).toMatchObject({ mode: 'stow', moving: false });
    expect(station.setDishMode('track')).toBe(true);
    const back = run(60_000);
    expect(back.dish.elDeg).toBeCloseTo(40, 1); expect(back.dish.azDeg).toBeCloseTo(direction(T0 + 121_000).azDeg, 1); expect(back.hasSignal).toBe(true);
  });

  it('keeps working when the dish swings past the zenith', () => {
    const { station, run } = rig(); run(1000); station.setDishMode('stow');
    let el = 0; while (el < 89) el = run(100).dish.elDeg;
    // It still rises, and brakes past the top.
    station.setDishMode('track');
    const highest = Math.max(...Array.from({ length: 40 }, () => run(100).dish.elDeg));
    expect(highest).toBeGreaterThan(90); expect(highest).toBeLessThan(93);
    expect(run(60_000)).toMatchObject({ hasSignal: true });
  });

  it('can switch a device while it has no power, and finds the switch so when the power returns', () => {
    const { station, run } = rig(); run(1000); run(1000, { isPlantPowered: false });
    station.setSwitch('hpa', false);
    expect(station.equipmentView().transmit).toMatchObject({ converter: { switchedOn: true, powered: false }, amplifier: { switchedOn: false, powered: false } });
    expect(run(7000).uplink).toBeNull(); expect(station.equipmentView().transmit.converter.powered).toBe(true);
  });
});

describe('a fault at the station', () => {
  it('of the amplifier stops the uplink, and the repair brings it back', () => {
    const { station, run } = rig(); run(1000);
    station.setFault('hpa', true); expect(run(1000)).toMatchObject({ uplink: null, hasSignal: true });
    expect(station.equipmentView().transmit.amplifier).toMatchObject({ switchedOn: true, powered: false });
    station.setFault('hpa', false); expect(run(1000).uplink).not.toBeNull();
  });

  it('of the converter switches the amplifier off until somebody switches it on', () => {
    const { station, run } = rig(); run(1000);
    station.setFault('buc', true); run(1000); station.setFault('buc', false);
    expect(run(7000).uplink).toBeNull();
    expect(station.equipmentView().transmit).toMatchObject({ converter: { powered: true }, amplifier: { switchedOn: false } });
    station.setSwitch('hpa', true); expect(run(1000).uplink).not.toBeNull();
  });

  it('of the converter while the site has no power leaves the amplifier off too', () => {
    const { station, run } = rig(); run(1000);
    const dark = { isPlantPowered: false };
    run(1000, dark); station.setFault('buc', true); run(1000, dark); station.setFault('buc', false); run(1000, dark);
    expect(run(7000).uplink).toBeNull();
    expect(station.equipmentView().transmit).toMatchObject({ converter: { powered: true }, amplifier: { switchedOn: false } });
    station.setSwitch('hpa', true); expect(run(1000).uplink).not.toBeNull();
  });

  it('of the converter while the amplifier is broken leaves the amplifier off after both repairs', () => {
    const { station, run } = rig(); run(1000);
    station.setFault('hpa', true); run(1000); station.setFault('buc', true); run(1000);
    station.setFault('buc', false); run(1000); station.setFault('hpa', false);
    expect(run(7000).uplink).toBeNull();
    expect(station.equipmentView().transmit).toMatchObject({ amplifier: { switchedOn: false } });
    station.setSwitch('hpa', true); expect(run(1000).uplink).not.toBeNull();
  });

  it('of the converter refuses to switch the amplifier on, also while the site has no power', () => {
    const { station, run } = rig(); run(1000);
    const dark = { isPlantPowered: false };
    run(1000, dark); station.setFault('buc', true);
    expect(station.setSwitch('hpa', true)).toBe(false);
    run(1000, dark); expect(station.setSwitch('hpa', true)).toBe(false);
    expect(station.equipmentView().transmit).toMatchObject({ amplifier: { switchedOn: false } });
    station.setFault('buc', false); expect(station.setSwitch('hpa', true)).toBe(true);
  });

  it('of the LNB stops the downlink only', () => {
    const { station, run } = rig(); run(1000);
    station.setFault('lnb', true); const out = run(1000);
    expect(out).toMatchObject({ downlink: null, hasSignal: false }); expect(out.uplink).not.toBeNull();
    station.setFault('lnb', false); expect(run(7000).hasSignal).toBe(true);
  });

  it('of the pedestal leaves the dish where it was, and it takes no command', () => {
    const { station, run } = rig(); const before = run(5000);
    station.setFault('pedestal', true); const stuck = run(60_000);
    expect(Math.abs(stuck.dish.azDeg - before.dish.azDeg)).toBeLessThan(0.2); expect(stuck.pointingErrorDeg!).toBeGreaterThan(3);
    expect(station.equipmentView().dish.conditions).toContain('pedestal.acu-fault');
    expect(station.setDishMode('stow')).toBe(false); expect(station.setDishMode('track')).toBe(false);
    station.setFault('pedestal', false); expect(run(30_000).pointingErrorDeg!).toBeLessThan(0.1);
  });

  it('stays over a restart, each of them, and so does the stow position', () => {
    const { station, run, save } = rig(); run(1000);
    station.setDishMode('stow'); run(60_000);
    for (const fault of STATION_FAULTS) station.setFault(fault, true);
    run(1000);
    const again = rig(throughFile(save())); again.run(1000); run(1000);
    expect(again.station.truthView().faults).toEqual([...STATION_FAULTS]);
    expect(again.station.equipmentView()).toEqual(station.equipmentView());
    expect(again.station.equipmentView().dish.mode).toBe('stow');
  });

  it('finds the switches of devices without power in a file from before the devices kept them', () => {
    for (const isOn of [true, false]) {
      const { station, run, save } = rig(); run(1000);
      station.setFault('buc', true); run(1000);
      const saved = throughFile(save()); let kept = 0;
      JSON.parse(JSON.stringify(saved.station.frontEnd), (key) => { if (key === 'heldSwitch') kept++; });
      expect(kept).toBe(1);
      saved.station.frontEnd = JSON.parse(JSON.stringify(saved.station.frontEnd), (key, value) => (key === 'heldSwitch' ? undefined : value));
      saved.station.frontEnd.switches = { buc: isOn };
      const old = rig(saved); old.run(1000);
      expect(old.station.equipmentView().transmit.converter).toMatchObject({ powered: false, switchedOn: isOn });
      old.station.setFault('buc', false); old.run(1000);
      expect(old.station.equipmentView().transmit.converter).toMatchObject({ powered: isOn, switchedOn: isOn });
    }
  });

  it('does not exist in a file from before there were faults', () => {
    const r = rig(); r.run(1000); const saved = throughFile(r.save());
    delete saved.station.frontEnd.faults; delete saved.station.mount.isFaulted; saved.station.frontEnd.switches = null;
    const old = rig(saved); old.run(1000);
    expect(old.station.truthView().faults).toEqual([]); expect(old.station.equipmentView().transmit.converter.powered).toBe(true);
  });
});
