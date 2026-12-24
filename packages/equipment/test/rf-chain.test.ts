import { describe, expect, it } from 'vitest';
import { SimulationClock } from '../src/clock';
import {
  type IfCarrier, MODEM_BOOT_MS, Modulator, type ModulatorState, randomStreams, ReceiveModem, type ReceiveModemState, RfChain, type RfChainInput,
  RfFrontEnd, SignalOrigin, TapPoint,
} from '../src/index';

const carrier = (frequency: number, power = -30): IfCarrier => ({
  signalId: `tx-${frequency}`, power, bandwidth: 10e6, frequency, modulation: 'QPSK', fec: '1/2', polarization: 'H', isDegraded: false,
  origin: SignalOrigin.TRANSMITTER,
}) as unknown as IfCarrier;

const modem = (c: IfCarrier, more: Partial<ModulatorState> = {}): ModulatorState => ({
  isPowered: true, isBooting: false, isTransmitting: true, isLoopback: true, isFaulted: false, hasIntermittentFault: false, carrier: c, ...more,
});
const receiver = (more: Partial<ReceiveModemState> = {}): ReceiveModemState => ({
  isPowered: true, isAfcEnabled: false, tuning: { centerHz: 1200e6, bandwidthHz: 10e6, modulation: 'QPSK', fec: '1/2' }, ...more,
});
const input = (more: Partial<RfChainInput> = {}): RfChainInput => ({
  antenna: { isPowered: true, rxCarriers: [], noiseAtLnaK: 50, polarizationDeg: 0, isLoopback: false, isRepositioning: false },
  gnss: { isSignalAvailable: true, disturbance: null },
  plant: { isLnbSupplyPowered: true, preLnaLossDb: 0, postLnaLossDb: 0 },
  hasModemSupply: true, ...more,
});

/** A chain with its transmit modem looped back to its receive modem at IF. */
function rig(tx: Partial<ModulatorState> = {}, rx: Partial<ReceiveModemState> = {}, frequency = 1200e6) {
  const clock = new SimulationClock();
  const context = { clock, random: randomStreams(7) };
  const chain = new RfChain(
    new RfFrontEnd(context),
    [new Modulator(clock, { unit: 1 }, modem(carrier(frequency), tx))],
    [new ReceiveModem(context, { id: 'rx1' }, receiver(rx))]
  );
  chain.frontEnd.filter.state.centerFrequency = 1200 as never;
  const run = (seconds: number, more: Partial<RfChainInput> = {}) => {
    const events = [];
    for (let i = 0; i < seconds * 60; i++) { clock.step(); events.push(...chain.update(input(more))); }
    return events;
  };
  return { chain, clock, run };
}

describe('RfChain', () => {
  it('locks a receive modem on the carrier of its own transmit modem', () => {
    const { chain, run } = rig();
    expect(run(5)).toEqual([{ device: 'receiveModem', index: 0, event: 'locked' }]);
    chain.modulators[0].setKeyed(false);
    expect(run(1)).toEqual([{ device: 'receiveModem', index: 0, event: 'lock-lost' }]);
  });

  it('has the carrier of a transmit modem on the line in the same step', () => {
    const { chain, run } = rig({ isTransmitting: false });
    run(1);
    expect(chain.frontEnd.agc.outputs).toHaveLength(0);
    chain.modulators[0].setKeyed(true);
    run(1 / 60);
    expect(chain.frontEnd.agc.outputs).toHaveLength(1);
  });

  it('reports a modem that finished its start-up', () => {
    const { chain, run } = rig({ isPowered: false, isTransmitting: false });
    chain.modulators[0].setPower(true);
    expect(run(MODEM_BOOT_MS / 1000 + 0.1)).toEqual([{ device: 'modulator', index: 0, event: 'boot-complete' }]);
  });

  it('passes on what the front end reports', () => {
    const clock = new SimulationClock();
    const warmup = { coldMs: 500, briefInterruptionMs: 100, perTimeOff: 1 };
    const chain = new RfChain(new RfFrontEnd({ clock, random: randomStreams(7) }, undefined, { hpa: { warmup } }));
    const run = (steps: number) => {
      const events = [];
      for (let i = 0; i < steps; i++) { clock.step(); events.push(...chain.update(input())); }
      return events;
    };
    chain.frontEnd.hpa.state.isPowered = false;
    run(60);
    chain.frontEnd.hpa.state.isPowered = true;
    run(1);
    chain.frontEnd.hpa.toggleOutput();
    const events = run(60);
    expect(events).toEqual([{ device: 'frontEnd', event: { module: 'hpa', code: 'hpa.enabled-after-warmup' } }]);
  });

  it('sends a carrier to the up-converter or back in loopback, never both', () => {
    const { chain, run } = rig({ isLoopback: false });
    run(1);
    expect(chain.frontEnd.agc.outputs).toHaveLength(0);
    expect(chain.frontEnd.tapCarriers()[TapPoint.TX_IF]).toHaveLength(1);
  });

  it('loses carriers and lock without the supply of the modems, and gets them back', () => {
    const { chain, run } = rig();
    run(5);
    expect(run(1, { hasModemSupply: false })).toEqual([{ device: 'receiveModem', index: 0, event: 'lock-lost' }]);
    expect(chain.frontEnd.agc.outputs).toHaveLength(0);
    expect(chain.receiveModems[0].lockHistory(false)).toBeNull();
    expect(run(5)).toEqual([{ device: 'receiveModem', index: 0, event: 'locked' }]);
  });

  it('gives a receive modem the line of another chain when its cable comes from there', () => {
    const quiet = rig({ isTransmitting: false }), sending = rig();
    sending.run(1);
    const line = sending.chain.frontEnd.receiveLine();
    expect(quiet.run(5, { receiveModemConnections: [{ line }] })).toEqual([{ device: 'receiveModem', index: 0, event: 'locked' }]);
    expect(quiet.run(1, { receiveModemConnections: [{ line, isIfConnected: false }] })).toEqual([{ device: 'receiveModem', index: 0, event: 'lock-lost' }]);
    quiet.run(5, { receiveModemConnections: [{ line }] });
    expect(quiet.run(1)).toEqual([{ device: 'receiveModem', index: 0, event: 'lock-lost' }]);
  });

  it('takes the up-converter, the amplifier and the reference off when the plant does not supply them', () => {
    const { chain, run } = rig({ isLoopback: false });
    run(1);
    const { buc, hpa, gpsdo } = chain.frontEnd;
    const { plant } = input();
    run(1, { plant: { ...plant, isBucSupplyPowered: false, isHpaSupplyPowered: false, isGpsdoSupplyPowered: false } });
    for (const unit of [buc, hpa, gpsdo]) { expect(unit.state.isPowered).toBe(false); expect(unit.isSwitchedOn).toBe(true); }
    expect(chain.frontEnd.lnb.state.isExtRefLocked).toBe(false);
    run(1);
    for (const unit of [buc, hpa, gpsdo]) expect(unit.state.isPowered).toBe(true);
    expect(gpsdo.outputs.isWarmedUp).toBe(false);
  });

  it('continues from a snapshot as if nothing happened', () => {
    const a = rig({}, { isAfcEnabled: true }, 1200.1e6);
    a.run(0.2);
    const b = rig({}, { isAfcEnabled: true }, 1200.1e6);
    b.run(0.2);
    const saved = JSON.parse(JSON.stringify(a.chain.snapshot()));
    b.chain.restore(saved);
    expect(b.run(4)).toEqual(a.run(4));
    expect(b.chain.snapshot()).toEqual(a.chain.snapshot());
    expect(() => new RfChain(a.chain.frontEnd).restore(saved)).toThrow('another number of modems');
  });
});

describe('ReceiveModem', () => {
  it('moves its tuning to the carrier and keeps the lock', () => {
    const { chain, run } = rig({}, { isAfcEnabled: true }, 1200.01e6);
    expect(run(5)).toEqual([{ device: 'receiveModem', index: 0, event: 'locked' }]);
    expect(Math.abs(chain.receiveModems[0].state.tuning.centerHz - 1200.01e6)).toBeLessThan(10);
    expect(chain.receiveModems[0].lockHistory(true)).toMatchObject({ lostAtMs: null });
  });

  it('leaves the tuning alone without automatic frequency control or power', () => {
    for (const rx of [{ isAfcEnabled: false }, { isAfcEnabled: true, isPowered: false }]) {
      const { chain, run } = rig({}, rx, 1200.01e6);
      run(1);
      expect(chain.receiveModems[0].state.tuning.centerHz).toBe(1200e6);
    }
  });

  it('reads nothing without a cable', () => {
    const m = new ReceiveModem({ clock: new SimulationClock(), random: randomStreams(1) }, { id: 'x' }, receiver());
    expect(m.update({ hasSupply: true, line: null })).toBeNull();
    expect(m.read({ hasSupply: true, line: null })).toBeNull();
  });
});
