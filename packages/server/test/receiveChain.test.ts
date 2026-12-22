import { describe, expect, it } from 'vitest';
import { TapPoint } from '@klgs/equipment';
import { DEFAULT_GROUND_RADIO } from '@klgs/space-link';
import { MAX_CATCH_UP_STEPS, ReceiveChain } from '../src/receiveChain';

function rig(seed = 'test') {
  let t = Date.UTC(2026, 11, 19, 6);
  const chain = new ReceiveChain(seed, () => t);
  const run = (ms: number, carrierDbm: number | null = -90) => { t += ms; chain.step(carrierDbm); };
  return { chain, run };
}

describe('the receive chain of the first station', () => {
  it('counts each gain once: the LNA sees the carrier the link gives', () => {
    const { chain, run } = rig(); run(1000, -97.5);
    const { lnb, tapCarriers } = { lnb: chain.frontEnd.lnb, tapCarriers: chain.frontEnd.tapCarriers() };
    expect(tapCarriers[TapPoint.RX_RF_POST_OMT][0].power).toBeCloseTo(-97.5, 9);
    expect(lnb.lnaOutputs[0].power + lnb.compressionDb - lnb.state.gain).toBeCloseTo(-97.5, 9);
    expect(chain.view().lnaInputDbm).toBeCloseTo(-97.5, 9);
  });

  it('gives the link the same numbers as no equipment model while healthy', () => {
    const { chain, run } = rig();
    for (const ms of [0, 1000, 60_000, 3_600_000]) {
      run(ms);
      const g = chain.ground();
      expect(g.receive!.systemTemperatureK).toBeCloseTo(150, 6);
      expect(g).toEqual({ ...DEFAULT_GROUND_RADIO, receive: { ...DEFAULT_GROUND_RADIO.receive, systemTemperatureK: g.receive!.systemTemperatureK } });
    }
    expect(chain.view()).toMatchObject({ lnb: { powered: true, referenceLocked: true }, gpsdo: { locked: true, warmingUp: false }, conditions: [] });
  });

  it('cannot receive while the LNB has no power', () => {
    const { chain, run } = rig(); run(1000);
    chain.frontEnd.lnb.setPower(false); run(1000);
    expect(chain.ground().receive).toBeNull();
    expect(chain.view()).toMatchObject({ lnb: { powered: false, referenceLocked: false }, outputDbm: null, systemTemperatureK: null });
    expect(chain.view().conditions).toContain('lnb.powered-off');
  });

  it('counts time beyond the catch-up cap for timers', () => {
    const { chain, run } = rig(); run(1000);
    chain.frontEnd.gpsdo.setPower(false); run(100); chain.frontEnd.gpsdo.setPower(true); run(100);
    expect(chain.view().gpsdo.warmingUp).toBe(true);
    expect((MAX_CATCH_UP_STEPS / 60) * 1000).toBeLessThan(3_600_000);
    run(3_600_000);
    expect(chain.view().gpsdo).toEqual({ locked: true, warmingUp: false });
  });

  it('repeats itself from the same seed', () => {
    const history = () => {
      const { chain, run } = rig('same'); const seen = [];
      run(1000); chain.frontEnd.lnb.setPower(false); run(1000); chain.frontEnd.lnb.setPower(true);
      for (let i = 0; i < 40; i++) { run(250); seen.push(chain.view()); }
      return seen;
    };
    expect(history()).toEqual(history());
  });
});
