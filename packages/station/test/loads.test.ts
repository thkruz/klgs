import { describe, expect, it } from 'vitest';
import { observeStation, readResources, S_BAND_LEO_STATION, withoutFading } from '../src';
import type { GroundStation, ResourceType } from '../src';
import { rig } from './rig';

const XMIT = 'Ccsds401SpaceLinkCarrierXmit'; const RCPT = 'Ccsds401SpaceLinkCarrierRcpt';
const LOADS = ['Transmitter', 'Receiver', 'Dish drive', 'Building services'];
const of = (station: GroundStation, type: ResourceType) => readResources(observeStation(station)).find((r) => r.name.type === type)!;
const stats = (station: GroundStation) => readResources(observeStation(station)).map((r) => r.stat);
function running() {
  const r = rig();
  r.run(5000);
  return r;
}
/** The first station with a battery that runs 20 s, so that a test can empty it. */
function onBattery() {
  const r = rig(undefined, { ...withoutFading(S_BAND_LEO_STATION), sitePower: { ...S_BAND_LEO_STATION.sitePower!, batteryRunMs: 20_000 } });
  r.run(1000);
  r.station.setFault('generator', true); r.station.setFault('mains', true);
  return r;
}
const switches = (station: GroundStation) => {
  const { converter, amplifier } = station.equipmentView().transmit;
  return { converter: converter.switchedOn, muted: converter.muted, amplifier: amplifier.switchedOn };
};

describe('the loads of the first station', () => {
  it('are four, and with all on the battery lasts its full run time', () => {
    expect(S_BAND_LEO_STATION.sitePower!.batteryRunMs).toBe(600_000);
    expect(S_BAND_LEO_STATION.sitePower!.loads!.map((l) => l.name)).toEqual(LOADS);
    const { station, run } = onBattery();
    expect(station.equipmentView().power.loads).toEqual(LOADS.map((name) => ({ name, on: true })));
    run(10_000); expect(station.power.batteryCharge).toBeCloseTo(0.5, 9);
    run(9000); expect(station.power.isPlantPowered).toBe(true);
    run(2000); expect(station.power.isPlantPowered).toBe(false);
  });

  it('drain the battery more slowly when shed, and never stop draining it', () => {
    const { station, run } = onBattery();
    for (const name of LOADS) station.power.setLoad(name, false);
    run(20_000);
    // What stays on is 300 of 2000.
    expect(station.power.batteryCharge).toBeCloseTo(0.85, 9);
  });

  it('take the uplink with the transmitter, and give it back with the switches as they were', () => {
    const { station, run } = running();
    station.setSwitch('mute', true); run(100); station.setSwitch('mute', false);
    expect(run(7000).uplink).not.toBeNull();
    station.power.setLoad('Transmitter', false);
    // Before the equipment has run with it, nothing leaves the station.
    expect(run(0).uplink).toBeNull();
    expect(run(2000).uplink).toBeNull();
    expect(station.equipmentView().transmit).toMatchObject({ converter: { switchedOn: true, powered: false }, amplifier: { switchedOn: true, powered: false, outputDbm: null } });
    expect(run(100).hasSignal).toBe(true);
    station.power.setLoad('Transmitter', true);
    run(100);
    expect(station.equipmentView().transmit.converter).toMatchObject({ powered: true, referenceLocked: false });
    expect(run(7000).uplink).not.toBeNull();
    expect(switches(station)).toEqual({ converter: true, muted: false, amplifier: true });
  });

  it('refuse to switch on a device whose load is off, and let it be switched off', () => {
    const { station, run } = running();
    station.power.setLoad('Transmitter', false);
    expect(station.setSwitch('buc', true)).toBe(false);
    expect(station.setSwitch('hpa', true)).toBe(false);
    run(100);
    expect(station.setSwitch('hpa', true)).toBe(false);
    expect(station.setSwitch('hpa', false)).toBe(true);
    station.power.setLoad('Transmitter', true); run(7000);
    expect(switches(station)).toMatchObject({ converter: true, amplifier: false });
  });

  it('take the LNB with the receiver', () => {
    const { station, run } = running();
    station.power.setLoad('Receiver', false);
    expect(run(0).downlink).toBeNull();
    expect(run(1000)).toMatchObject({ hasSignal: false, downlink: null });
    expect(station.receiveView().lnb.powered).toBe(false);
    expect(run(100).uplink).not.toBeNull();
    station.power.setLoad('Receiver', true);
    expect(run(8000).hasSignal).toBe(true);
  });

  it('take the pedestal with the dish drive, which starts up again', () => {
    const { station, run } = running();
    station.power.setLoad('Dish drive', false);
    expect(station.setDishMode('stow')).toBe(false);
    const stopped = run(100).dish;
    expect(run(20_000).dish).toEqual(stopped);
    expect(station.pedestal.isLivePowered).toBe(false);
    station.power.setLoad('Dish drive', true);
    run(1000);
    expect(of(station, 'Antenna').stat).toBe('configured');
    expect(station.equipmentView().dish.mode).toBe('track');
    run(5000);
    expect(of(station, 'Antenna').stat).toBe('operational');
  });

  it('change no equipment with the building services', () => {
    const { station, run } = running();
    station.power.setLoad('Building services', false);
    expect(run(1000)).toMatchObject({ hasSignal: true });
    expect(stats(station)).toEqual(['operational', 'operational', 'operational', 'operational', 'operational']);
  });

  it('keep a device fault through a drop and a restore', () => {
    for (const [load, fault] of [['Transmitter', 'buc'], ['Transmitter', 'hpa'], ['Receiver', 'lnb'], ['Dish drive', 'pedestal']] as const) {
      const { station, run } = running();
      station.setFault(fault, true); run(1000);
      station.power.setLoad(load, false); run(1000);
      station.power.setLoad(load, true); run(8000);
      expect(station.truthView().faults, fault).toEqual([fault]);
      expect(of(station, fault === 'lnb' ? RCPT : fault === 'pedestal' ? 'Antenna' : XMIT).stat, fault).toBe('interrupted');
    }
  });

  it('read as halted, with a condition that says so, not as interrupted', () => {
    for (const [load, type] of [['Transmitter', XMIT], ['Receiver', RCPT], ['Dish drive', 'Antenna']] as const) {
      const { station, run } = running();
      expect(of(station, type).conditions).not.toContain('site.load-off');
      station.power.setLoad(load, false); run(1000);
      expect(of(station, type), load).toMatchObject({ stat: 'halted' });
      expect(of(station, type).conditions, load).toContain('site.load-off');
      expect(stats(station).filter((s) => s !== 'operational'), load).toEqual(['halted']);
      expect(of(station, 'klgsSitePower').stat).toBe('operational');
      station.power.setLoad(load, true); run(8000);
      expect(of(station, type).conditions, load).not.toContain('site.load-off');
    }
  });

  it('are restored as they were from a file', () => {
    const r = running();
    r.station.power.setLoad('Transmitter', false); r.run(1000);
    const other = rig(JSON.parse(JSON.stringify(r.save())));
    expect(other.run(1000).uplink).toBeNull();
    expect(other.station.equipmentView().power.loads![0]).toEqual({ name: 'Transmitter', on: false });
    other.station.power.setLoad('Transmitter', true);
    expect(other.run(7000).uplink).not.toBeNull();
  });

  it('are all on after a file from before there were loads', () => {
    const r = running();
    const saved = r.save(); delete saved.station.sitePower!.shed;
    const other = rig(saved);
    expect(other.run(1000)).toMatchObject({ hasSignal: true });
    expect(other.station.equipmentView().power.loads!.every((l) => l.on)).toBe(true);
  });
});
