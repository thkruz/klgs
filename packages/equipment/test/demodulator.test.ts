import { describe, expect, it } from 'vitest';
import {
  adcStatusForLevel, codedPer, Demodulator, type DemodulatorInput, type DemodulatorTuning, type EquipmentContext, type IfCarrier,
  modcodFor, readAdc, SignalOrigin, symbolRateHz,
} from '../src/index';

const RS = 30e6; // 36 MHz at a roll-off of 0.2
const N0 = -125; // dBm/Hz. The channel then sits near the converter's usual drive
const tuning: DemodulatorTuning = { centerHz: 1200e6, bandwidthHz: 36e6, modulation: 'QPSK', fec: '3/4' };
const NEEDED = 4.03 + 1; // EN 302 307-1 Table 13, plus the implementation loss
const inDb = (x: number) => 10 * Math.log10(x);

/** A carrier at this Es/N0 over the thermal noise. */
const carrier = (esN0Db: number, more: Partial<Record<keyof IfCarrier, unknown>> = {}): IfCarrier => ({
  signalId: 'c', power: N0 + inDb(RS) + esN0Db, bandwidth: 36e6, frequency: 1200e6, modulation: 'QPSK', fec: '3/4',
  polarization: 'H', isDegraded: false, origin: SignalOrigin.NOTCH_FILTER, ...more,
}) as IfCarrier;

function rig(draw = 0.5, equalizer?: 'mmse' | 'none') {
  let now = 0;
  const names: string[] = [];
  const context: EquipmentContext = {
    clock: { runMs: () => now, nowMs: () => now },
    random: (name) => { names.push(name); return { next: () => draw, uniform: () => 0, gaussian: () => 0 }; },
  };
  const demod = new Demodulator(context, { id: 'rx1', equalizer });
  const input = (carriers: IfCarrier[], more: Partial<DemodulatorInput> = {}): DemodulatorInput => ({ isPowered: true, carriers, noiseDbm: (hz) => N0 + inDb(hz), ...more });
  const read = (carriers: IfCarrier[], ms = 0, more: Partial<DemodulatorInput> = {}, t = tuning) => {
    now += ms;
    return demod.update(input(carriers, more), t);
  };
  return { context, demod, input, read, names };
}

/** Lock on a carrier and return the rig. */
function locked(esN0Db = 12) {
  const r = rig();
  r.read([carrier(esN0Db)]);
  expect(r.read([carrier(esN0Db)], 1000).lock).toBe('locked');
  return r;
}

describe('Demodulator readings', () => {
  it('measures Es/N0 in the symbol rate and C/N in the tuned bandwidth', () => {
    const c = rig().read([carrier(12)]).carrier!;
    expect(c.symbolRateHz).toBeCloseTo(RS, 3);
    expect(c.esN0Db).toBeCloseTo(12, 6);
    expect(c.cnDb).toBeCloseTo(12 - inDb(1.2), 6);
    expect(c.cn0DbHz).toBeCloseTo(c.cnDb + inDb(36e6), 6);
    expect(c.interferenceDbm).toBeUndefined();
  });

  it('counts a co-channel carrier in both readings', () => {
    const wanted = carrier(20);
    const other = carrier(20, { signalId: 'x', power: wanted.power - 10, modulation: 'null' });
    const c = rig().read([wanted, other]).carrier!;
    expect(c.interfererCount).toBe(1);
    expect(c.interferenceDbm).toBeCloseTo(wanted.power - 10, 6);
    // Equal shapes: C/I is 10 dB in a flat band, and the matched filter passes Rs of the interferer's 1.2 Rs.
    expect(c.cnDb).toBeCloseTo(-inDb(1.2 * 0.01 + 0.1), 6);
    expect(c.esN0Db).toBeCloseTo(-inDb(0.01 + 0.1 / 1.2), 6);
  });

  it('adds the noise the carrier brought from the satellite', () => {
    const c = rig().read([carrier(12, { upstreamCn0DbHz: inDb(RS) + 12 })]).carrier!;
    expect(c.esN0Db).toBeCloseTo(12 - inDb(2), 6);
  });

  it('takes phase noise off Es/N0, and a narrow IF filter costs more without an equalizer', () => {
    const noisy = rig().read([carrier(20, { phaseNoiseDbcHz: -60 })]).carrier!;
    expect(noisy.phaseNoisePenaltyDb).toBeGreaterThan(0);
    const filtered = (bandwidthHz: number, equalizer?: 'none') => rig(0.5, equalizer).read([carrier(20)], 0, { filter: { bandwidthHz, order: 6 } }).carrier!;
    expect(filtered(200e6).filterDistortionDb).toBeCloseTo(0, 2);
    const cut = filtered(20e6, 'none');
    expect(cut.filterDistortionDb).toBeGreaterThan(filtered(20e6).filterDistortionDb);
    expect(cut.effectiveEsN0Db).toBeCloseTo(cut.esN0Db - cut.adc.penaltyDb - cut.filterDistortionDb, 9);
  });

  it('sees nothing out of band, wider than its band, or under the noise', () => {
    const { read } = rig();
    for (const c of [carrier(12, { frequency: 1300e6 }), carrier(12, { bandwidth: 40e6 }), carrier(-12)]) expect(read([c])).toMatchObject({ carrier: null, lock: 'unlocked' });
  });

  it('picks the payload over a stronger narrow carrier', () => {
    const spike = carrier(30, { signalId: 'spike', bandwidth: 1e6 });
    expect(rig().read([spike, carrier(12)]).carrier!.signalId).toBe('c');
  });
});

describe('Demodulator lock', () => {
  it('locks after the acquisition time and not before', () => {
    const { read, names } = rig();
    expect(read([carrier(12)]).lock).toBe('acquiring');
    const ms = (0.5 + 2e6 / RS) * 1000;
    expect(read([carrier(12)], ms - 1).lock).toBe('acquiring');
    expect(read([carrier(12)], 2).lock).toBe('locked');
    expect(names).toEqual(['rx-acquire:rx1:c:0']);
  });

  it('acquires half a dB above the threshold and lets go half a dB below it', () => {
    const low = rig();
    low.read([carrier(NEEDED + 0.4)]);
    expect(low.read([carrier(NEEDED + 0.4)], 5000).lock).toBe('unlocked');
    const { read } = locked();
    expect(read([carrier(NEEDED - 0.3)], 100)).toMatchObject({ lock: 'locked', isLowMargin: true });
    expect(read([carrier(NEEDED + 1.3)], 100).isLowMargin).toBe(true);
    expect(read([carrier(NEEDED + 1.7)], 100).isLowMargin).toBe(false);
    expect(read([carrier(NEEDED - 0.7)], 100).lock).toBe('unlocked');
  });

  it.each([
    ['another modulation', { modulation: '8QAM' }], ['another code rate', { fec: '1/2' }],
    ['a lower symbol rate', { bandwidth: 34e6 }],
  ])('never locks to %s', (_name, more) => {
    const { read } = rig();
    read([carrier(25, more)]);
    expect(read([carrier(25, more)], 20_000).lock).toBe('unlocked');
  });

  it('does not lock without power, and power loss forgets the history', () => {
    const { demod, read } = locked();
    expect(read([carrier(12)], 100, { isPowered: false }).lock).toBe('unlocked');
    expect(demod.lockHistory(true, tuning)).toBeNull();
  });

  it('keeps the lock when a copy suffix changes and starts again on another carrier', () => {
    const { read } = locked();
    expect(read([carrier(12, { signalId: 'c#2' })], 16).lock).toBe('locked');
    expect(read([carrier(12, { signalId: 'd' })], 16).lock).toBe('acquiring');
  });

  it('remembers when lock was lost until a retune', () => {
    const { demod, read } = locked();
    read([], 500);
    read([], 500);
    expect(demod.lockHistory(true, tuning)).toEqual({ lostAtMs: 1500, signalId: 'c' });
    expect(demod.lockHistory(true, { ...tuning, centerHz: 1300e6 })).toBeNull();
  });

  it('follows a drifting carrier in small steps without losing the history', () => {
    const { demod, read } = locked();
    const step = (offsetHz: number) => Demodulator.afcStepHz(read([carrier(12, { frequency: 1200e6 + offsetHz })]));
    expect([step(5), step(50), step(5000), step(-5000)]).toEqual([0, 50, 200, -200]);
    const moved = { ...tuning, centerHz: tuning.centerHz + 200 };
    demod.followTuning(moved);
    expect(demod.lockHistory(true, moved)).toEqual({ lostAtMs: null, signalId: 'c' });
  });

  it('continues from a snapshot', () => {
    const { context, demod, input } = locked();
    const copy = new Demodulator(context, { id: 'rx1' }, JSON.parse(JSON.stringify(demod.snapshot())));
    expect(copy.update(input([carrier(12)]), tuning).lock).toBe('locked');
    expect(copy.lockHistory(true, tuning)).toEqual({ lostAtMs: null, signalId: 'c' });
  });
});

describe('converter and coding', () => {
  it('grades the drive level', () => {
    expect([10, -1, -8, -32, -60].map((dbfs) => adcStatusForLevel(dbfs))).toEqual(['severe-clipping', 'clipping', 'optimal', 'low-level', 'severe-low']);
    expect(readAdc(-30).penaltyDb).toBeLessThan(0.05);
  });

  it('puts the thresholds at the table value plus the implementation loss', () => {
    expect(modcodFor('QPSK', '3/4')).toMatchObject({ idealEsN0Db: 4.03, thresholdEsN0Db: NEEDED, source: 'table' });
    expect(modcodFor('BPSK', '3/4')!.idealEsN0Db).toBeCloseTo(4.03 - inDb(2), 9);
    expect(modcodFor('QPSK', '7/8')!.source).toBe('interpolated');
    expect(modcodFor('null', '3/4')).toBeNull();
    expect(symbolRateHz(36e6)).toBeCloseTo(RS, 3);
  });

  it('falls from all frames lost to almost none within 1.2 dB', () => {
    const m = modcodFor('QPSK', '3/4')!;
    expect(codedPer(m.thresholdEsN0Db - 1.2, m)).toBe(1);
    expect(codedPer(m.thresholdEsN0Db, m)).toBeCloseTo(1e-7, 12);
  });
});
