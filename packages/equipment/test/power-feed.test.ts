import { describe, expect, it } from 'vitest';
import { APC_SMT2200RM2U_BATTERY, ATS_RETURN_DELAY_MS, PowerFeed, type PowerFeedConfig, type PowerFeedInput, SimulationClock, type UpsBattery } from '../src/index';

const battery: UpsBattery = { ratedW: 1000, runMsAtRated: 60_000, rechargeMs: 600_000 };
/** Mains to a UPS; an ATS takes the UPS first and the mains second; a strip behind it feeds a modem. A server has a cord on each. */
const config: PowerFeedConfig = {
  supplies: ['mains', 'mains2'],
  units: [
    { id: 'server', kind: 'load', watts: 400, inputs: { psu1: 'ups/1', psu2: 'mains2' } },
    { id: 'modem', kind: 'load', watts: 100, inputs: { in: 'strip/1' } },
    { id: 'strip', kind: 'strip', outlets: ['1', '2'], inputs: { in: 'ats/1' } },
    { id: 'ats', kind: 'ats', preferred: 'a', outlets: ['1'], inputs: { a: 'ups/2', b: 'mains2' } },
    { id: 'ups', kind: 'ups', battery, outlets: ['1', '2'], inputs: { in: 'mains' } },
  ],
};

function rig(given = config) {
  const clock = new SimulationClock();
  const feed = new PowerFeed(clock, given);
  const run = (seconds: number, input: PowerFeedInput = {}) => {
    const events: string[] = [];
    for (let i = 0; i < Math.round(seconds * 60); i++) { clock.step(); events.push(...feed.update(input).map((e) => `${e.unit} ${e.event}`)); }
    return events;
  };
  return { clock, feed, run };
}
const dead = (...points: string[]): PowerFeedInput => ({ live: Object.fromEntries(points.map((p) => [p, false])) });

describe('PowerFeed', () => {
  it('has all units powered and the loads added up when everything is live', () => {
    const { feed, run } = rig();
    expect(run(1)).toEqual([]);
    for (const u of config.units) expect(feed.isPowered(u.id)).toBe(true);
    // The server draws half of its power from each of its cords.
    expect(feed.ups('ups')).toMatchObject({ charge: 1, isOnBattery: false, loadW: 300 });
  });

  it('runs a UPS on its battery until that is empty', () => {
    const { feed, run } = rig();
    run(1);
    const off = dead('mains', 'mains2');
    // Now the server draws all of its power from the UPS: 500 W, so twice the rated run time.
    expect(run(1, off)).toEqual(['ups on-battery']);
    expect(feed.ups('ups')).toMatchObject({ isOnBattery: true, loadW: 500 });
    expect(feed.ups('ups').remainingMs / 1000).toBeCloseTo(119, 0);
    expect(run(118.5, off)).toEqual([]);
    expect(run(1, off)).toEqual(['ups battery-empty', 'ups power-lost', 'server power-lost', 'ats power-lost', 'strip power-lost', 'modem power-lost']);
    expect(run(0.1).sort()).toEqual(['ats power-returned', 'modem power-returned', 'server power-returned', 'strip power-returned', 'ups power-returned']);
    run(60);
    expect(feed.ups('ups').charge).toBeCloseTo(0.1, 2);
  });

  it('lasts longer in the battery when a load is switched off', () => {
    const { feed, run } = rig();
    run(1, { ...dead('mains', 'mains2'), watts: { server: 0 } });
    expect(feed.ups('ups').loadW).toBe(100);
    expect(feed.ups('ups').remainingMs).toBeGreaterThan(590_000);
    run(1, { ...dead('mains', 'mains2'), watts: { server: 0, modem: 0 } });
    expect(feed.ups('ups').remainingMs).toBe(Number.POSITIVE_INFINITY);
    const { charge } = feed.ups('ups');
    run(1, { ...dead('mains', 'mains2'), watts: { server: 0, modem: 0 } });
    expect(feed.ups('ups').charge).toBe(charge);
  });

  it('transfers without a gap and goes back after the preferred input was there for a while', () => {
    const { feed, run } = rig();
    run(1);
    expect(run(5, dead('ups/2'))).toEqual(['ats transferred']);
    expect(feed.activeInput('ats')).toBe('b');
    expect(feed.isPowered('modem')).toBe(true);
    expect(run(ATS_RETURN_DELAY_MS / 1000 - 1)).toEqual([]);
    // A second failure starts the wait again.
    run(0.1, dead('ups/2'));
    expect(run(ATS_RETURN_DELAY_MS / 1000 - 1)).toEqual([]);
    expect(run(2)).toEqual(['ats transferred']);
    expect(feed.activeInput('ats')).toBe('a');
  });

  it('leaves the return delay out when the input in use fails', () => {
    const { feed, run } = rig();
    run(1, dead('ups/2'));
    run(1);
    expect(run(1, dead('mains2'))).toEqual(['ats transferred']);
    expect(feed.activeInput('ats')).toBe('a');
  });

  it('cuts only what is behind a dead outlet or cord', () => {
    const { feed, run } = rig();
    expect(run(1, dead('strip/1'))).toEqual(['modem power-lost']);
    expect([feed.isLive('strip/1'), feed.isLive('strip/2'), feed.isLive('modem/in')]).toEqual([false, true, false]);
    expect(run(1, dead('modem/in'))).toEqual([]);
    expect([feed.isLive('strip/1'), feed.isPowered('modem')]).toEqual([true, false]);
    expect(run(1, dead('server/psu1'))).toEqual(['modem power-returned']);
    expect(feed.isPowered('server')).toBe(true);
    expect(run(1, dead('server/psu1', 'server/psu2'))).toEqual(['server power-lost']);
  });

  it('has no power at an input that is not plugged in', () => {
    const { feed } = rig({ supplies: ['mains'], units: [{ id: 'x', kind: 'load', watts: 1, inputs: { in: null } }] });
    expect(feed.isPowered('x')).toBe(false);
  });

  it('gives the stated run times of the UPS', () => {
    const minutes = (watts: number) => {
      const { feed } = rig({ supplies: ['mains'], units: [
        { id: 'ups', kind: 'ups', battery: APC_SMT2200RM2U_BATTERY, outlets: ['1'], inputs: { in: 'mains' } },
        { id: 'x', kind: 'load', watts, inputs: { in: 'ups/1' } },
      ] });
      return feed.ups('ups').remainingMs / 60_000;
    };
    expect(minutes(1920)).toBeCloseTo(6.6, 6);
    expect(minutes(1000)).toBeCloseTo(17.7, 1);
  });

  it('continues from a snapshot as if nothing happened', () => {
    const a = rig();
    a.run(2, dead('ups/2'));
    a.run(3, dead('mains'));
    const saved = JSON.parse(JSON.stringify(a.feed.snapshot()));
    const b = rig();
    b.clock.step(5 * 60);
    b.feed.restore(saved);
    expect(b.feed.ups('ups')).toEqual(a.feed.ups('ups'));
    expect(b.run(40, dead('mains'))).toEqual(a.run(40, dead('mains')));
    expect(b.feed.snapshot()).toEqual(a.feed.snapshot());
  });

  it('refuses names that do not exist, rings and values that make no sense', () => {
    const { feed } = rig();
    expect(() => feed.update(dead('strip/9'))).toThrow('strip/9');
    expect(() => feed.update({ watts: { ups: 1 } })).toThrow('ups');
    expect(() => feed.isPowered('nobody')).toThrow('nobody');
    expect(() => feed.isLive('nowhere')).toThrow('nowhere');
    expect(() => feed.ups('modem')).toThrow('not a UPS');
    expect(() => feed.setCharge('ups', 2)).toThrow(RangeError);
    const strip = (id: string, from: string) => ({ id, kind: 'strip' as const, outlets: ['1'], inputs: { in: from } });
    const build = (...units: PowerFeedConfig['units']) => () => new PowerFeed(new SimulationClock(), { supplies: ['mains'], units });
    expect(build(strip('a', 'b/1'), strip('b', 'a/1'))).toThrow('ring');
    expect(build(strip('a', 'b/1'))).toThrow('b/1');
    expect(build(strip('a', 'mains'), strip('a', 'mains'))).toThrow('different names');
    expect(build({ ...strip('a', 'mains'), inputs: {} })).toThrow('one input');
    expect(build({ id: 'x', kind: 'load', watts: -1, inputs: {} })).toThrow('draw');
    expect(build({ id: 'x', kind: 'ats', preferred: 'c', outlets: ['1'], inputs: { a: 'mains', b: null } })).toThrow('two inputs');
    expect(build({ ...strip('x', 'mains'), kind: 'ups', battery: { ...battery, rechargeMs: 0 } })).toThrow('above 0');
  });
});
