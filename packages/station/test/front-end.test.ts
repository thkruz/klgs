import { describe, expect, it } from 'vitest';
import { SignalOrigin, TapPoint, fnv1a, randomStreams } from '@klgs/equipment';
import { S_BAND_LEO_STATION } from '../src';
import { MAX_CATCH_UP_STEPS, StationFrontEnd } from '../src/front-end';
import { linkCarrier } from '../src/link';

const ANTENNA_K = 42;

function rig(seed = 'test') {
  let t = 0; const T0 = Date.UTC(2026, 11, 19, 6);
  const chain = new StationFrontEnd({ clock: { runMs: () => t, nowMs: () => T0 + t }, random: randomStreams(fnv1a(seed)) }, S_BAND_LEO_STATION.receive, S_BAND_LEO_STATION.transmit);
  const run = (ms: number, carrierDbm: number | null = -90) => {
    t += ms;
    chain.update({ carrier: carrierDbm === null ? null : linkCarrier('downlink', 2245e6, carrierDbm, SignalOrigin.SATELLITE_RX, 'RHCP'), antennaNoiseK: ANTENNA_K, uplinkHz: 2067e6, isPlantPowered: true });
  };
  return { chain, run };
}

describe('the receive chain of the S-band station', () => {
  it('counts each gain once: the LNA sees the carrier the link gives', () => {
    const { chain, run } = rig(); run(1000, -97.5);
    const { lnb, tapCarriers } = { lnb: chain.equipment.lnb, tapCarriers: chain.equipment.tapCarriers() };
    expect(tapCarriers[TapPoint.RX_RF_POST_OMT][0].power).toBeCloseTo(-97.5, 9);
    expect(lnb.lnaOutputs[0].power + lnb.compressionDb - lnb.state.gain).toBeCloseTo(-97.5, 9);
    expect(chain.receiveView().lnaInputDbm).toBeCloseTo(-97.5, 9);
  });

  it('gives the link the noise of the LNA and mixer alone, and adds the antenna noise once in its own reading', () => {
    // LNA 0.6 dB: 290 (10^0.06 - 1) = 42.965 K. Mixer 16 dB behind 40 dB: 290 (10^1.6 - 1) / 10^4 = 1.126 K.
    const lnbK = 42.965 + 1.126;
    const { chain, run } = rig();
    for (const ms of [0, 1000, 60_000, 3_600_000]) {
      run(ms);
      expect(chain.receiverK).toBeCloseTo(lnbK, 2);
      expect(chain.receiveView().systemTemperatureK).toBeCloseTo(ANTENNA_K + lnbK, 2);
    }
    expect(chain.receiveView()).toMatchObject({ lnb: { powered: true, referenceLocked: true }, gpsdo: { locked: true, warmingUp: false }, conditions: [] });
  });

  it('cannot receive while the LNB has no power', () => {
    const { chain, run } = rig(); run(1000);
    chain.equipment.lnb.setPower(false); run(1000);
    expect(chain.receiverK).toBeNull();
    expect(chain.receiveView()).toMatchObject({ lnb: { powered: false, referenceLocked: false }, outputDbm: null, systemTemperatureK: null });
    expect(chain.receiveView().conditions).toContain('lnb.powered-off');
  });

  it('reports the GPSDO unlocked in holdover, with the LNB still locked to its 10 MHz', () => {
    const { chain, run } = rig(); run(1000); run(10_000);
    chain.equipment.gpsdo.setGnssSwitch(false); run(1000);
    expect(chain.receiveView()).toMatchObject({ lnb: { referenceLocked: true }, gpsdo: { locked: false, warmingUp: false } });
  });

  it('counts time beyond the catch-up cap for timers', () => {
    const { chain, run } = rig(); run(1000);
    chain.equipment.gpsdo.setPower(false); run(100); chain.equipment.gpsdo.setPower(true); run(100);
    expect(chain.receiveView().gpsdo.warmingUp).toBe(true);
    expect((MAX_CATCH_UP_STEPS / 60) * 1000).toBeLessThan(3_600_000);
    run(3_600_000);
    expect(chain.receiveView().gpsdo).toEqual({ locked: true, warmingUp: false });
  });

  it('repeats itself from the same seed', () => {
    const history = () => {
      const { chain, run } = rig('same'); const seen = [];
      run(1000); chain.equipment.lnb.setPower(false); run(1000); chain.equipment.lnb.setPower(true);
      for (let i = 0; i < 40; i++) { run(250); seen.push(chain.receiveView()); }
      return seen;
    };
    expect(history()).toEqual(history());
  });
});
