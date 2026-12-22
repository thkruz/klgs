import { describe, expect, it } from 'vitest';
import { DEFAULT_NOTCH, NotchFilter, type NotchFilterAction } from '../src/notch-filter';
import { SignalOrigin } from '../src/signal-origin';
import type { dB, IfCarrier, MHz } from '../src/units';
import fixture from './fixtures/notch-filter.json';
import { context, ifCarrier, roundTrip, summary } from './rx-rig';

const through = (notch: NotchFilter, ...carriers: IfCarrier[]) => {
  notch.update({ carriers });
  return notch.outputs;
};
const enable = (notch: NotchFilter, index: number, depth = 30, bandwidth = 8) => notch.setNotch(index, { enabled: true, depth: depth as dB, bandwidth: bandwidth as MHz });

describe('NotchFilter', () => {
  it('starts with three disabled notches that pass everything', () => {
    const notch = new NotchFilter(context());
    expect(DEFAULT_NOTCH).toEqual({ centerFrequency: 1500, bandwidth: 1, depth: 20, enabled: false });
    expect(notch.state.notches.map((n) => [n.centerFrequency, n.enabled])).toEqual([[1200, false], [1500, false], [1800, false]]);
    const [out] = through(notch, ifCarrier('a', 1500e6, -40));
    expect(out.power).toBe(-40);
    expect(out.origin).toBe(SignalOrigin.NOTCH_FILTER);
  });

  it('takes the depth off a tone and only the slice off a wide carrier', () => {
    const notch = new NotchFilter(context());
    enable(notch, 1);
    const [tone, wide, far] = through(notch, ifCarrier('t', 1500e6, -40, 0), ifCarrier('w', 1500e6, -40, 36e6), ifCarrier('f', 1900e6, -40));
    expect(tone.power).toBeCloseTo(-70, 6);
    expect(-40 - wide.power).toBeGreaterThan(0.7);
    expect(-40 - wide.power).toBeLessThan(1.5);
    expect(wide.notchLossDb).toBeCloseTo(-40 - wide.power, 9);
    expect(far.power).toBeCloseTo(-40, 6);
  });

  it('adds up notches', () => {
    const notch = new NotchFilter(context());
    enable(notch, 0, 20);
    enable(notch, 1, 20);
    notch.setNotch(0, { centerFrequency: 1500 as MHz });
    expect(through(notch, ifCarrier('t', 1500e6, -40, 0))[0].power).toBeCloseTo(-80, 6);
  });

  it('passes everything while unpowered', () => {
    const notch = new NotchFilter(context());
    enable(notch, 1);
    expect(notch.setPower(false)).toEqual({ code: 'notch-filter.power', isPowered: false });
    expect(notch.setPower(false)).toBeNull();
    expect(through(notch, ifCarrier('t', 1500e6, -40, 0))[0].power).toBe(-40);
  });

  it('reports a notch change once and ignores a bad index', () => {
    const notch = new NotchFilter(context());
    expect(enable(notch, 0)).toEqual({ code: 'notch-filter.notch-changed', notch: 1, centerFrequency: 1200, bandwidth: 8, depth: 30, enabled: true });
    expect(enable(notch, 0)).toBeNull();
    expect(notch.setNotch(3, { enabled: true })).toBeNull();
    expect(notch.getNotch(7)).toEqual(DEFAULT_NOTCH);
  });

  it('reports each pair of enabled notches that overlap', () => {
    const notch = new NotchFilter(context());
    for (let i = 0; i < 3; i++) notch.setNotch(i, { centerFrequency: (1500 + i * 0.5) as MHz });
    expect(notch.conditions()).toEqual([]);
    for (let i = 0; i < 3; i++) enable(notch, i);
    expect(notch.conditions().map((c) => [c.first, c.second])).toEqual([[1, 2], [1, 3], [2, 3]]);
  });

  it('reports no overlap while unpowered', () => {
    const notch = new NotchFilter(context());
    enable(notch, 0);
    enable(notch, 1);
    notch.setNotch(0, { centerFrequency: 1500 as MHz });
    expect(notch.conditions()).toHaveLength(1);
    notch.setPower(false);
    expect(notch.conditions()).toEqual([]);
  });

  it('matches the recorded run of the original module', () => {
    const notch = new NotchFilter(context(fixture.seed));
    const samples = (fixture.phases as any[]).map((phase, n) => {
      if (phase.power !== undefined) notch.setPower(phase.power);
      const actions: (NotchFilterAction | null)[] = (phase.notches ?? []).map(([i, config]: [number, object]) => notch.setNotch(i, config));
      expect(actions.every(Boolean)).toBe(true);
      notch.update(phase.input);
      const alarms = notch.conditions().map((c) => `Notch ${c.first} and ${c.second} overlap`);
      return { step: n + 1, state: notch.snapshot().state, alarms, out: notch.outputs.map(summary) };
    });
    // Sample 5 alarms: the original reported overlaps while unpowered; fixed here.
    const [before, unpowered, after] = [samples.slice(0, 4), samples[4], samples.slice(5)];
    expect(unpowered.state.isPowered).toBe(false);
    expect(unpowered.alarms).toEqual([]);
    expect(roundTrip(before)).toEqual(fixture.samples.slice(0, 4));
    expect(roundTrip({ ...unpowered, alarms: undefined })).toEqual(roundTrip({ ...fixture.samples[4], alarms: undefined }));
    expect(roundTrip(after)).toEqual(fixture.samples.slice(5));
  });

  it('gives the same output from a save taken with notches set', () => {
    const notch = new NotchFilter(context());
    enable(notch, 1);
    const saved = roundTrip(notch.snapshot());
    enable(notch, 2); // the save is a copy, so a later change does not reach it
    notch.setNotch(2, { enabled: false, bandwidth: 1 as MHz, depth: 20 as dB });
    const restored = new NotchFilter(context(), saved.state, saved.memory);
    const carriers = [ifCarrier('w', 1500e6, -40, 36e6)];
    expect(through(restored, ...carriers)).toEqual(through(notch, ...carriers));
  });
});
