import { describe, expect, it } from 'vitest';
import { S_BAND_LEO_3M7, TapPoint, peakGainDbi, pointingLossDb } from '@klgs/equipment';
import { circularPolarizationLossDb, axialRatioFromOppositeHandLossDb } from 'rftk';
import { S_BAND_LEO_STATION } from '../src';
import { UPLINK_HZ, direction, T0, rig } from './rig';

describe('the transmit chain of the S-band station', () => {
  it('gives 10 W at the feed, and counts the feed loss once', () => {
    const { station, run } = rig(); run(1000);
    const [behindOmt] = station.frontEnd.tapCarriers()[TapPoint.TX_RF_POST_OMT];
    expect(behindOmt.power - S_BAND_LEO_3M7.feedLossDb).toBeCloseTo(40, 6);
    expect(station.frontEnd.omt.outputs.tx[0].frequency).toBeCloseTo(UPLINK_HZ, 0); expect(behindOmt.polarization).toBe('RHCP');
    expect(station.frontEnd.conditions()).toEqual([]);
  });

  it('puts that power, the dish gain and the path at the spacecraft', () => {
    const { run } = rig(); const { uplink } = run(1000);
    const gain = peakGainDbi(S_BAND_LEO_3M7, UPLINK_HZ) - pointingLossDb(S_BAND_LEO_3M7, 0, UPLINK_HZ)
      - circularPolarizationLossDb({ axialRatio: axialRatioFromOppositeHandLossDb(S_BAND_LEO_3M7.xpdDb!), hand: 'matched' });
    const freeSpace = 20 * Math.log10((4 * Math.PI * 1e6 * UPLINK_HZ) / 299792458); const gas = S_BAND_LEO_STATION.path.gasLossDb(UPLINK_HZ, 40);
    expect(uplink!.isotropicPowerDbm).toBeCloseTo(40 + gain - freeSpace - gas, 2);
  });

  it('sends the first time it is asked', () => { expect(rig().update().uplink).not.toBeNull(); });

  it.each([
    ['the amplifier has no power', (f) => f.hpa.setPower(false)],
    ['the amplifier output is off', (f) => f.hpa.toggleOutput()],
    ['the up-converter has no power', (f) => { f.buc.state.isPowered = false; }],
    ['the up-converter is muted', (f) => { f.buc.state.isMuted = true; }],
    ['the up-converter has no reference', (f) => f.gpsdo.setPower(false)],
    ['the frequency is outside its filter', (f) => { f.buc.state.loFrequency = 900 as typeof f.buc.state.loFrequency; }],
  ] as [string, (f: ReturnType<typeof rig>['station']['frontEnd']) => void][])('sends nothing while %s, and still receives', (_, fault) => {
    const { station, run } = rig(); expect(run(1000).uplink).not.toBeNull();
    fault(station.frontEnd); const out = run(1000);
    expect(out.uplink).toBeNull(); expect(out.hasSignal).toBe(true);
  });

  it('follows the level and the frequency of the chain', () => {
    const { station, run } = rig(); const healthy = run(1000).uplink!;
    station.frontEnd.hpa.setBackOff(8); station.frontEnd.buc.state.loFrequency = 1001 as typeof station.frontEnd.buc.state.loFrequency;
    const changed = run(1000).uplink!;
    expect(changed.frequencyHz - healthy.frequencyHz).toBeCloseTo(1e6, 0);
    expect(healthy.isotropicPowerDbm - changed.isotropicPowerDbm).toBeCloseTo(3, 2);
  });

  it('is dead without plant power, and comes back by itself with the switches as they were', () => {
    const { station, run } = rig(); const before = run(1000).dish;
    const dark = run(5000, { isPlantPowered: false });
    expect(dark).toMatchObject({ uplink: null, downlink: null, hasSignal: false }); expect(dark.dish.azDeg).toBeCloseTo(before.azDeg, 6);
    expect(station.receiveView().lnb.powered).toBe(false);
    // The up-converter pulls in within 5 s. The oven of the reference is still hot after so short an outage.
    const back = run(7000);
    expect(back.uplink).not.toBeNull(); expect(back.hasSignal).toBe(true);
    expect(Math.abs(back.uplink!.frequencyHz - UPLINK_HZ)).toBeLessThan(30e3); expect(back.dish.azDeg).toBeCloseTo(direction(T0 + 13_000).azDeg, 1);
  });

  it('leaves an amplifier off that was off before the plant went out', () => {
    const { station, run } = rig(); run(1000); station.frontEnd.hpa.setPower(false);
    run(1000, { isPlantPowered: false }); expect(run(7000).uplink).toBeNull(); expect(station.frontEnd.hpa.state.isPowered).toBe(false);
  });
});
