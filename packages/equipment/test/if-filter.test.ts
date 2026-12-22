import { describe, expect, it } from 'vitest';
import { FILTER_BANDWIDTH_CONFIGS, IfFilter } from '../src/if-filter';
import { SignalOrigin } from '../src/signal-origin';
import type { IfCarrier, MHz } from '../src/units';
import fixture from './fixtures/if-filter.json';
import { context, ifCarrier, roundTrip, summary } from './rx-rig';

const through = (filter: IfFilter, ...carriers: IfCarrier[]) => {
  filter.update({ carriers, loopbackCarriers: [] });
  return filter.outputs;
};

describe('IfFilter', () => {
  it('has 17 settings, wider ones noisier', () => {
    expect(FILTER_BANDWIDTH_CONFIGS).toHaveLength(17);
    expect(FILTER_BANDWIDTH_CONFIGS[0]).toMatchObject({ bandwidth: 0.0001, label: '100 Hz' });
    expect(FILTER_BANDWIDTH_CONFIGS[16]).toMatchObject({ bandwidth: 320, label: '320 MHz' });
    for (let i = 1; i < 17; i++) {
      expect(FILTER_BANDWIDTH_CONFIGS[i].bandwidth).toBeGreaterThan(FILTER_BANDWIDTH_CONFIGS[i - 1].bandwidth);
      expect(FILTER_BANDWIDTH_CONFIGS[i].noiseFloor).toBeGreaterThan(FILTER_BANDWIDTH_CONFIGS[i - 1].noiseFloor);
    }
  });

  it('takes its characteristics from the index, on construction and on change', () => {
    const filter = new IfFilter(context(), { ...IfFilter.defaultState(), bandwidthIndex: 8 });
    expect(filter.state).toMatchObject({ bandwidth: 1, insertionLoss: 2.8, noiseFloor: -114 });
    filter.setBandwidthIndex(13.4);
    expect(filter.state).toMatchObject({ bandwidthIndex: 13, bandwidth: 40, insertionLoss: 1.8 });
    expect(filter.config.label).toBe('40 MHz');
  });

  it('clips a wide carrier and leaves a narrow one its bandwidth', () => {
    const [wide, narrow] = through(new IfFilter(context()), ifCarrier('w', 1200e6, -40, 36e6), ifCarrier('n', 1200e6, -40, 1e6));
    expect(wide.bandwidth).toBe(20e6);
    expect(wide.occupiedBandwidth).toBe(36e6);
    expect(narrow.bandwidth).toBe(1e6);
    expect(narrow.power).toBeCloseTo(-42, 3);
    expect(narrow.origin).toBe(SignalOrigin.IF_FILTER_BANK);
  });

  it('takes the Butterworth skirt off a tone outside a fixed passband', () => {
    const filter = new IfFilter(context(), { ...IfFilter.defaultState(), centerFrequency: 1200 as MHz });
    const [edge] = through(filter, ifCarrier('cw', 1210e6, -40, 0));
    expect(edge.power).toBeCloseTo(-40 - 2 - 3.01, 0); // half a passband off centre
  });

  it('passes the loop carriers after the received ones', () => {
    const filter = new IfFilter(context());
    filter.update({ carriers: [ifCarrier('rx', 1200e6, -40)], loopbackCarriers: [ifCarrier('loop', 1047e6, -10)] });
    expect(filter.outputs.map((c) => c.signalId)).toEqual(['rx', 'loop']);
  });

  it('passes nothing and reports nothing while unpowered', () => {
    const filter = new IfFilter(context(), { ...IfFilter.defaultState(), isPowered: false, bandwidthIndex: 0 });
    filter.update({ carriers: [ifCarrier('rx', 1200e6, -40)], loopbackCarriers: [ifCarrier('loop', 1200e6, -10)] });
    expect(filter.outputs).toEqual([]);
    expect(filter.conditions()).toEqual([]);
  });

  it('reports insertion loss above 3 dB only', () => {
    const filter = new IfFilter(context());
    filter.setBandwidthIndex(6);
    expect(filter.conditions()).toEqual([]);
    filter.setBandwidthIndex(0);
    expect(filter.conditions()).toEqual([{ code: 'if-filter.insertion-loss-high', insertionLossDb: 6 }]);
  });

  it('matches the recorded run of the original module', () => {
    const filter = new IfFilter(context(fixture.seed));
    const samples = (fixture.phases as any[]).map((phase, n) => {
      if (phase.bandwidthIndex !== undefined) filter.setBandwidthIndex(phase.bandwidthIndex);
      Object.assign(filter.state, phase.set ?? {});
      filter.update(phase.input);
      const alarms = filter.conditions().map((c) => `Filter insertion loss high (${c.insertionLossDb.toFixed(1)} dB)`);
      return { step: n + 1, state: { ...filter.state }, alarms, out: filter.outputs.map(summary) };
    });
    expect(roundTrip(samples)).toEqual(fixture.samples);
  });

  it('gives the same output from a save taken with a changed setting', () => {
    const filter = new IfFilter(context());
    filter.setBandwidthIndex(10);
    filter.state.centerFrequency = 1202 as MHz;
    const saved = roundTrip(filter.snapshot());
    const restored = new IfFilter(context(), saved.state, saved.memory);
    const carriers = [ifCarrier('w', 1200e6, -40, 36e6)];
    expect(through(restored, ...carriers)).toEqual(through(filter, ...carriers));
    expect(restored.snapshot()).toEqual(filter.snapshot());
  });
});
