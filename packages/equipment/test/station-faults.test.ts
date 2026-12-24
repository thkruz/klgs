import { describe, expect, it } from 'vitest';
import { SimulationClock } from '../src/clock';
import {
  externalNoiseDbm, gainToTapDb, type IfCarrier, MODEM_BOOT_MS, Modulator, MODULATOR_INTERNAL_REFERENCE_PPM, preAgcNoiseDbm, randomStreams, ReceiveModem,
  RECEIVE_MODEM_INTERNAL_REFERENCE_PPM, RfChain, type RfChainInput, type RfChainSnapshot, RfFrontEnd, SignalOrigin, TapPoint,
} from '../src/index';

const KTB_290_1HZ_DBM = 10 * Math.log10(1.380649e-23 * 290) + 30;
const carrier = (id: string, frequency: number): IfCarrier => ({
  signalId: id, power: -30, bandwidth: 5e6, frequency, modulation: 'QPSK', fec: '1/2', polarization: 'H', isDegraded: false,
  origin: SignalOrigin.TRANSMITTER,
}) as unknown as IfCarrier;
const sky = { ...carrier('sky', 4.1e9), power: -90, bandwidth: 5e6, polarization: 'V' };

/** Two transmit and two receive modems. The receive modems sit on a carrier from the antenna. */
function rig(isLoopback = false) {
  const clock = new SimulationClock();
  const context = { clock, random: randomStreams(7) };
  const front = new RfFrontEnd(context);
  const modulators = [1150e6, 1250e6].map((hz, unit) => new Modulator(clock, { unit }, {
    isPowered: true, isBooting: false, isTransmitting: true, isLoopback, isFaulted: false, hasIntermittentFault: false, carrier: carrier(`tx${unit}`, hz),
  }));
  const ifHz = Math.abs(front.lnb.state.loFrequency * 1e6 - 4.1e9);
  const receive = ['rx0', 'rx1'].map((id) => new ReceiveModem(context, { id }, {
    isPowered: true, isAfcEnabled: false, tuning: { centerHz: ifHz, bandwidthHz: 5e6, modulation: 'QPSK', fec: '1/2' },
  }));
  const chain = new RfChain(front, modulators, receive);
  front.filter.state.centerFrequency = (ifHz / 1e6) as never;
  const input = (more: Partial<RfChainInput>): RfChainInput => ({
    antenna: { isPowered: true, rxCarriers: [sky as never], noiseAtLnaK: 50, polarizationDeg: 0, isLoopback: false, isRepositioning: false },
    gnss: { isSignalAvailable: true, disturbance: null },
    plant: { isLnbSupplyPowered: true, preLnaLossDb: 0, postLnaLossDb: 0 },
    hasModemSupply: true, ...more,
  });
  const run = (seconds: number, more: Partial<RfChainInput> = {}) => {
    const events = [];
    for (let i = 0; i < Math.round(seconds * 60); i++) { clock.step(); events.push(...chain.update(input(more))); }
    return events;
  };
  const txIf = () => (chain.frontEnd.tapCarriers()[TapPoint.TX_IF] ?? []).map((c) => c.signalId);
  const locks = () => receive.map((m) => m.snapshot().memory.wasLocked);
  return { chain, front, run, txIf, locks, input, ifHz };
}
const without = <T extends object>(plant: T) => ({ plant: { isLnbSupplyPowered: true, preLnaLossDb: 0, postLnaLossDb: 0, ...plant } });

describe('station faults', () => {
  it('changes nothing when every new input says that all is connected', () => {
    const a = rig(); const b = rig();
    const all: Partial<RfChainInput> = {
      ...without({ isAgcSupplyPowered: true }), references: { buc: true, lnb: true }, openIfSegments: [],
      modulatorConnections: [{ hasSupply: true, hasReference: true, isIfConnected: true }, undefined],
      receiveModemConnections: [undefined, { hasSupply: true, hasReference: true, isIfConnected: true }],
    };
    expect(b.run(6, all)).toEqual(a.run(6));
    const strip = ({ frontEnd: { links, ...front }, ...rest }: RfChainSnapshot) => ({ front, agc: links?.agc, buc: links?.buc, ...rest });
    expect(strip(b.chain.snapshot())).toEqual(strip(a.chain.snapshot()));
    expect(a.locks()).toEqual([true, true]);
  });

  describe('one transmit modem', () => {
    it('leaves the combined IF without its cable, and the other carrier gets the power back', () => {
      const { chain, front, run, txIf } = rig();
      // Wide filter and strong carriers, so that the two compress the converter together.
      Object.assign(front.buc.state, { filterLowHz: 1e9, filterHighHz: 20e9, gain: 60 });
      for (const m of chain.modulators) m.state.carrier.power = 0 as never;
      run(6);
      expect(txIf()).toEqual(['tx0', 'tx1']);
      const before = front.buc.outputs.filter((c) => !c.isDistortion);
      run(1, { modulatorConnections: [{ isIfConnected: false }] });
      expect(txIf()).toEqual(['tx1']);
      const [left] = front.buc.outputs.filter((c) => !c.isDistortion);
      expect(left.signalId).toBe('tx1');
      expect(left.power).toBeGreaterThan(before[1].power + 1);
      expect(chain.modulators[0].state.isTransmitting).toBe(true);
      run(1 / 60);
      expect(txIf()).toEqual(['tx0', 'tx1']);
    });

    it('keeps its IF loopback without the cable', () => {
      const { front, run } = rig(true);
      run(1, { modulatorConnections: [{ isIfConnected: false }, { isIfConnected: false }], antenna: null });
      expect(front.snapshot().links?.input.transmit.loopbackCarriers).toHaveLength(2);
    });

    it('starts again when its supply returns, and its carrier follows', () => {
      const { chain, run, txIf } = rig();
      run(1);
      run(1, { modulatorConnections: [{ hasSupply: false }] });
      expect(txIf()).toEqual(['tx1']);
      expect(chain.modulators[0].setKeyed(true)).toBe(false);
      expect(chain.modulators[0].conditions()).toEqual([]);
      run(MODEM_BOOT_MS / 1000 - 0.1);
      expect(chain.modulators[0].state).toMatchObject({ isBooting: true, isPowered: false });
      expect(txIf()).toEqual(['tx1']);
      expect(run(0.2)).toContainEqual({ device: 'modulator', index: 0, event: 'boot-complete' });
      expect(txIf()).toEqual(['tx0', 'tx1']);
      expect(chain.modulators[0].snapshot().memory).not.toHaveProperty('supply');
    });

    it('stays off when it was switched off without a supply', () => {
      const { chain, run, txIf } = rig();
      const lost = { modulatorConnections: [{ hasSupply: false }] };
      run(1, lost);
      chain.modulators[0].setPower(false);
      run(1 / 60, lost);
      run(6);
      expect(chain.modulators[0].state).toMatchObject({ isBooting: false, isPowered: false });
      expect(txIf()).toEqual(['tx1']);
    });

    it('starts only with a supply when it was switched on without one', () => {
      const { chain, run } = rig();
      const lost = { modulatorConnections: [{ hasSupply: false }] };
      chain.modulators[0].setPower(false);
      run(1, lost);
      chain.modulators[0].setPower(true);
      run(8, lost);
      expect(chain.modulators[0].state).toMatchObject({ isBooting: true, isPowered: false });
      run(MODEM_BOOT_MS / 1000 + 0.1);
      expect(chain.modulators[0].state).toMatchObject({ isBooting: false, isPowered: true });
    });

    it('is off frequency by its own oscillator without the reference', () => {
      const { chain, run, front } = rig();
      run(1, { modulatorConnections: [undefined, { hasReference: false }] });
      const [a, b] = (front.tapCarriers()[TapPoint.TX_IF] ?? []) as IfCarrier[];
      expect(a.frequency).toBe(1150e6);
      expect(b.frequency - 1250e6).toBeCloseTo(1250 * MODULATOR_INTERNAL_REFERENCE_PPM, 3);
      expect(chain.modulators[1].conditions()).toEqual([{ code: 'modulator.internal-reference' }]);
      run(1 / 60);
      expect(chain.modulators[1].conditions()).toEqual([]);
    });
  });

  describe('one receive modem', () => {
    it.each([['cable', { isIfConnected: false }], ['supply', { hasSupply: false }]])('loses its lock without its %s, and the other keeps it', (_, lost) => {
      const { run, locks } = rig();
      run(6);
      expect(run(1, { receiveModemConnections: [lost] })).toEqual([{ device: 'receiveModem', index: 0, event: 'lock-lost' }]);
      expect(locks()).toEqual([false, true]);
      run(6);
      expect(locks()).toEqual([true, true]);
    });

    it('reads an offset without the reference and does not count it as a retune', () => {
      const { chain, front, run, ifHz } = rig();
      run(6);
      const offset = () => chain.receiveModems.map((m) => m.read({ hasSupply: true, line: front.receiveLine() })?.carrier?.offsetHz ?? Number.NaN);
      const [before] = offset();
      expect(run(1, { receiveModemConnections: [{ hasReference: false }] })).toEqual([]);
      const [own, station] = offset();
      const error = ifHz * RECEIVE_MODEM_INTERNAL_REFERENCE_PPM / 1e6;
      expect(own - station).toBeCloseTo(-error, 3);
      expect(station).toBeCloseTo(before, 0);
      expect(chain.receiveModems[0].lockHistory(true)).toMatchObject({ lostAtMs: null });
      expect(chain.receiveModems[0].state.tuning.centerHz).toBe(ifHz);
    });
  });

  it.each(['buc', 'lnb'] as const)('takes the 10 MHz from the %s alone', (unit) => {
    const { front, run } = rig();
    run(20);
    run(1, { references: { [unit]: false } });
    expect(front.buc.state.isExtRefLocked).toBe(unit !== 'buc');
    expect(front.lnb.state.isExtRefLocked).toBe(unit !== 'lnb');
    expect(Math.abs(front[unit].state.frequencyError)).toBeGreaterThan(100);
    run(20);
    expect(front[unit].state.isExtRefLocked).toBe(true);
  });

  describe('a break in the receive IF', () => {
    it.each(['lnbToFilter', 'filterToAgc'] as const)('at %s leaves only thermal noise and the gain behind it', (segment) => {
      const { chain, front, run, locks } = rig();
      run(6);
      const lnb = front.lnb.outputs[0].power;
      run(3, { openIfSegments: [segment] });
      expect(front.lnb.outputs[0].power).toBeCloseTo(lnb, 1);
      expect(front.filter.outputs).toHaveLength(segment === 'filterToAgc' ? 1 : 0);
      expect(front.agc.outputs).toEqual([]);
      expect(locks()).toEqual([false, false]);
      // The loop turns the gain up all the way on noise.
      const { currentGain, maxGain } = front.agc.state;
      expect(currentGain).toBeCloseTo(maxGain, 1);
      expect(front.receiveLine().noiseDbm(1e6)).toBeCloseTo(KTB_290_1HZ_DBM + 60 + currentGain, 3);
      expect(externalNoiseDbm(front.pathState())).toBeCloseTo(KTB_290_1HZ_DBM + 10 * Math.log10(front.filter.state.bandwidth * 1e6) + currentGain, 3);
      expect(chain.frontEnd.agc.conditions()).toContainEqual({ code: 'agc.noise-only' });
      run(6);
      expect(locks()).toEqual([true, true]);
    });

    it('shows the dips of the notches only when it is ahead of them', () => {
      const { front, run } = rig();
      front.coupler.setTapPointA(TapPoint.RX_IF);
      front.notchFilter.setNotch(0, { centerFrequency: 1980 as never, bandwidth: 4 as never, depth: 40 as never, enabled: true });
      run(1, { openIfSegments: ['lnbToFilter'] });
      expect([front.tapLines().a.notches, front.receiveLine().notches]).toMatchObject([{ length: 1 }, { length: 1 }]);
      run(1, { openIfSegments: ['filterToAgc'] });
      expect([front.tapLines().a.notches, front.receiveLine().notches]).toEqual([[], []]);
    });

    it('takes the dip of a notch off the noise at the AGC only when the break is ahead of the notch', () => {
      const { front, run, ifHz } = rig();
      const widthMHz = front.filter.state.bandwidth;
      const noise = (segment: 'lnbToFilter' | 'filterToAgc') => { run(0.1, { openIfSegments: [segment] }); return preAgcNoiseDbm(front.pathState()); };
      const flat = noise('lnbToFilter');
      expect(flat).toBeCloseTo(KTB_290_1HZ_DBM + 10 * Math.log10(widthMHz * 1e6), 6);
      front.notchFilter.setNotch(0, { centerFrequency: (ifHz / 1e6) as never, bandwidth: (widthMHz / 2) as never, depth: 40 as never, enabled: true });
      expect(noise('lnbToFilter')).toBeLessThan(flat - 2);
      expect(noise('filterToAgc')).toBeCloseTo(flat, 6);
    });

    it('behind the analyzer tap takes the signal from the modems only', () => {
      const { front, run, locks } = rig();
      run(6);
      const before = front.tapCarriers()[TapPoint.RX_IF]?.[0].power ?? Number.NaN;
      run(1, { openIfSegments: ['agcToModems'] });
      expect(locks()).toEqual([false, false]);
      expect(front.tapCarriers()[TapPoint.RX_IF]?.[0].power).toBeCloseTo(before, 1);
      expect(front.receiveLine().carriers).toEqual([]);
      expect(front.receiveLine().noiseDbm(1)).toBeCloseTo(KTB_290_1HZ_DBM, 6);
    });

    it('in one analyzer cable empties only that line', () => {
      const { front, run, locks } = rig();
      front.coupler.setTapPointA(TapPoint.RX_IF);
      front.coupler.setTapPointB(TapPoint.RX_IF);
      run(6, { openIfSegments: ['analyzerA'] });
      const { a, b } = front.tapLines();
      expect([a.carriers.length, b.carriers.length]).toEqual([0, 1]);
      expect(a.noiseDbm(1e6)).toBe(Number.NEGATIVE_INFINITY);
      expect(locks()).toEqual([true, true]);
    });
  });

  it.each([false, true])('has no receive IF behind an AGC without a supply (bypassed: %s)', (isBypassed) => {
    const { front, run, locks } = rig();
    front.agc.state.isBypassed = isBypassed;
    run(6);
    run(1, without({ isAgcSupplyPowered: false }));
    expect(front.notchFilter.outputs).toHaveLength(1);
    expect(front.agc.outputs).toEqual([]);
    expect(front.agc.status()).toBe('no-supply');
    expect(front.conditions().filter((c) => c.module === 'agc')).toEqual([{ module: 'agc', code: 'agc.no-supply' }]);
    expect(front.receiveLine().noiseDbm(1e6)).toBe(Number.NEGATIVE_INFINITY);
    expect(gainToTapDb(front.pathState(), TapPoint.RX_IF)).toBe(Number.NEGATIVE_INFINITY);
    expect(locks()).toEqual([false, false]);
    run(6);
    expect(locks()).toEqual([true, true]);
  });

  it('continues from a snapshot taken during the faults', () => {
    const faults: Partial<RfChainInput> = {
      ...without({ isAgcSupplyPowered: false }), references: { lnb: false }, openIfSegments: ['analyzerB'],
      modulatorConnections: [{ hasSupply: false }, { hasReference: false }], receiveModemConnections: [{ hasReference: false }],
    };
    const a = rig(); const b = rig();
    a.run(6); b.run(6);
    a.run(1, faults); b.run(1, faults);
    b.chain.restore(JSON.parse(JSON.stringify(a.chain.snapshot())));
    expect(b.front.agc.status()).toBe('no-supply');
    expect(b.run(8)).toEqual(a.run(8));
    expect(b.chain.snapshot()).toEqual(a.chain.snapshot());
  });
});
