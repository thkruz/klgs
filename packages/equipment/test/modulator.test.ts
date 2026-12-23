import { describe, expect, it } from 'vitest';
import { type IfCarrier, Modulator, type ModulatorState, SignalOrigin } from '../src/index';

const carrier = (power = -20, bandwidth = 10e6) => ({
  signalId: 'm1', power, bandwidth, frequency: 1400e6, modulation: 'QPSK', fec: '1/2', polarization: null, isDegraded: false, origin: SignalOrigin.TRANSMITTER,
}) as unknown as IfCarrier;

function rig(more: Partial<ModulatorState> = {}) {
  const time = { ms: 0 };
  const clock = { runMs: () => time.ms, nowMs: () => time.ms };
  const state: ModulatorState = {
    isPowered: true, isBooting: false, isTransmitting: false, isLoopback: false, isFaulted: false, hasIntermittentFault: false, carrier: carrier(), ...more,
  };
  const modem = new Modulator(clock, { unit: 0 }, state);
  const run = (ms: number) => { time.ms += ms; return modem.update(); };
  return { time, clock, state, modem, run };
}

describe('Modulator', () => {
  it('starts up for four seconds and refuses the key until then', () => {
    const { modem, state, run } = rig({ isPowered: false });
    expect(modem.setKeyed(true)).toBe(false);
    expect(modem.setPower(true)).toBe('booting');
    expect(modem.setPower(true)).toBeNull();
    expect(run(3999)).toEqual([]);
    expect([modem.setKeyed(true), modem.bootRemainingMs, state.isPowered]).toEqual([false, 1, false]);
    expect(run(1)).toEqual(['boot-complete']);
    expect([modem.setKeyed(true), modem.output?.signalId]).toEqual([true, 'm1']);
  });

  it('drops the carrier at once when switched off, and the power after 250 ms', () => {
    const { modem, state, run } = rig();
    modem.setKeyed(true);
    expect(modem.setPower(false)).toBe('shutting-down');
    expect([modem.output, state.isPowered, modem.setKeyed(true)]).toEqual([null, true, false]);
    expect([run(249), run(1), state.isPowered]).toEqual([[], ['power-off'], false]);
  });

  it('stays on when switched back on during the shutdown', () => {
    const { modem, state, run } = rig();
    modem.setPower(false);
    run(100);
    expect(modem.setPower(true)).toBeNull();
    expect([run(1000), state.isPowered]).toEqual([[], true]);
  });

  it('stops a start-up, and finishes one when the run time starts again', () => {
    const { modem, time, state, run } = rig({ isPowered: false });
    time.ms = 60_000;
    modem.setPower(true);
    expect(modem.setPower(false)).toBe('boot-stopped');
    run(5000);
    expect(state.isPowered).toBe(false);
    modem.setPower(true);
    time.ms = 0;
    expect(modem.update()).toEqual(['boot-complete']);
  });

  it('trips over the budget when keyed and when changed on the air', () => {
    // 0 dBm in 10 MHz is a load of 10 dBm, all of the budget.
    const { modem, state } = rig({ carrier: carrier(0) });
    modem.setKeyed(true);
    expect([modem.budgetPercent, state.isFaulted]).toEqual([100, false]);
    expect(modem.conditions()).toEqual([{ code: 'modulator.near-budget', percent: 100 }]);
    modem.configure({ power: 1 as IfCarrier['power'] });
    expect([modem.budgetPercent, state.isFaulted, modem.output]).toEqual([126, true, null]);
  });

  it('resets a trip only with the key off', () => {
    const { modem, state, run } = rig({ carrier: carrier(3) });
    modem.setKeyed(true);
    modem.resetFault();
    expect([run(250), state.isFaulted]).toEqual([['fault-reset'], true]);
    modem.setKeyed(false);
    modem.resetFault();
    expect([run(250), state.isFaulted]).toEqual([['fault-reset'], false]);
  });

  it('drops out one second in five with an intermittent fault', () => {
    const { modem, run } = rig({ hasIntermittentFault: true });
    modem.setKeyed(true);
    run(0);
    const seen: boolean[] = [];
    for (let i = 0; i < 100; i++) { seen.push(modem.output !== null); run(100); }
    const off = seen.filter((on) => !on).length;
    expect(seen.slice(0, 40)).toEqual(Array(40).fill(true));
    expect([off, seen.slice(40, 50).filter((on) => !on).length]).toEqual([20, 10]);
  });

  it('says nothing about an intermittent fault while it is off', () => {
    expect(rig({ hasIntermittentFault: true, isPowered: false }).modem.conditions()).toEqual([]);
    expect(rig({ hasIntermittentFault: true, isLoopback: true }).modem.conditions().map((c) => c.code)).toEqual(['modulator.intermittent-fault', 'modulator.loopback']);
  });

  it('continues a start-up from a snapshot', () => {
    const { modem, clock, run, time } = rig({ isPowered: false });
    modem.setPower(true);
    run(3000);
    const { state, memory } = JSON.parse(JSON.stringify(modem.snapshot()));
    const copy = new Modulator(clock, { unit: 0 }, state, memory);
    expect(copy.bootRemainingMs).toBe(1000);
    time.ms += 1000;
    expect(copy.update()).toEqual(['boot-complete']);
  });
});
