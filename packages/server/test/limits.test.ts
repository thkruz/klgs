import { describe, expect, it } from 'vitest';
import raw from '@klgs/mission-klsat/profiles/spacecraft/klsat-1/systems.json';
import { SysMonitor, TREND_SLOTS, TREND_STEP_MS, buildEventLog, limitState, violationText } from '@klgs/mission/systems/limits';
import type { Limits, RowSpec } from '@klgs/mission/systems/limits';
import { sysRowDefs } from '../src/ground';

const L: Limits = { redLow: 3.3, yellowLow: 3.5, yellowHigh: 4.3, redHigh: 4.4, min: 3, max: 4.5 };

describe('limitState', () => {
  it('classifies at and across every threshold', () => {
    expect(limitState(3.9, L)).toBe('nominal');
    expect(limitState(3.5, L)).toBe('nominal');
    expect(limitState(3.49, L)).toBe('caution');
    expect(limitState(3.29, L)).toBe('warning');
    expect(limitState(4.31, L)).toBe('caution');
    expect(limitState(4.41, L)).toBe('warning');
  });
  it('requires a strict crossing at each boundary', () => {
    expect(limitState(3.3, L)).toBe('caution');
    expect(limitState(4.3, L)).toBe('nominal');
    expect(limitState(4.4, L)).toBe('caution');
  });

  it('recognizes a single red threshold and ignores non-finite thresholds', () => {
    expect(limitState(-1, { redLow: 0 })).toBe('warning');
    expect(limitState(1, { redHigh: 0 })).toBe('warning');
    expect(limitState(1, { redHigh: Infinity, yellowLow: NaN })).toBeNull();
  });

  it('gives no state without thresholds or without a value', () => {
    expect(limitState(5, { min: 0, max: 10 })).toBeNull();
    expect(limitState(5, null)).toBeNull();
    expect(limitState(null, L)).toBeNull();
    expect(limitState(NaN, L)).toBeNull();
  });
  it('supports one-sided limits', () => {
    expect(limitState(10, { yellowHigh: 3, redHigh: 4 })).toBe('warning');
    expect(limitState(-100, { yellowHigh: 3, redHigh: 4 })).toBe('nominal');
    expect(limitState(20, { redLow: 15, yellowLow: 30 })).toBe('caution');
  });
  it('names the crossed threshold', () => {
    expect(violationText(41.2, { yellowHigh: 40, redHigh: 45 }, 'caution', 'degC', 1)).toBe('41.2 degC above yellow high 40.0 degC');
    expect(violationText(2.9, L, 'warning', 'V', 2)).toBe('2.90 V below red low 3.30 V');
  });
});

const spec = (mnemonic: string, limits: Limits | null): RowSpec => ({ mnemonic, blockId: 'b', blockLabel: 'Block', label: mnemonic, unit: 'V', decimals: 2, limits });

describe('SysMonitor', () => {
  it('logs entering and clearing a violation once each and counts it in the master caution', () => {
    const m = new SysMonitor([spec('A', L), spec('B', { min: 0, max: 1 })]);
    expect(m.update(1000, { A: { value: 3.9, stale: false }, B: { value: 0.5, stale: false } }, false)).toEqual([]);
    const enter = m.update(2000, { A: { value: 4.35, stale: false } }, false);
    expect(enter).toHaveLength(1);
    expect(enter[0]).toMatchObject({ kind: 'LIMIT', level: 'caution', tag: 'A' });
    expect(m.update(3000, { A: { value: 4.36, stale: false } }, false)).toEqual([]);
    const v = m.view(3000, []);
    expect(v.master.count).toBe(1);
    expect(v.master.items[0]).toMatchObject({ mnemonic: 'A', level: 'caution' });
    expect(v.rows.A.state).toBe('caution');
    expect(v.rows.B.state).toBeNull();
    const up = m.update(4000, { A: { value: 4.5, stale: false } }, false);
    expect(up[0]).toMatchObject({ level: 'warning' });
    const clear = m.update(5000, { A: { value: 3.9, stale: false } }, false);
    expect(clear[0]).toMatchObject({ kind: 'LIMIT', level: 'clear', tag: 'A' });
    expect(m.view(5000, []).master.count).toBe(0);
  });
  it('treats a stale value as no state and logs stale and recovered', () => {
    const m = new SysMonitor([spec('A', L)]);
    m.update(1000, { A: { value: 4.35, stale: false } }, false);
    const st = m.update(2000, { A: { value: 4.35, stale: true } }, false);
    expect(st.some((e) => e.kind === 'STALE' && e.level === 'stale')).toBe(true);
    const v = m.view(2000, []);
    expect(v.rows.A.state).toBeNull();
    expect(v.rows.A.stale).toBe(true);
    expect(v.master.count).toBe(0);
    const back = m.update(3000, { A: { value: 3.9, stale: false } }, false);
    expect(back.some((e) => e.kind === 'STALE' && e.level === 'clear')).toBe(true);
  });
  it('does not log per-row stale events while the whole link is stale', () => {
    const m = new SysMonitor([spec('A', L)]);
    m.update(1000, { A: { value: 3.9, stale: false } }, false);
    expect(m.update(2000, { A: { value: 3.9, stale: true } }, true)).toEqual([]);
  });
  it('keeps min, max and a trend of at most 60 points over 10 minutes', () => {
    const m = new SysMonitor([spec('A', L)]);
    for (let i = 0; i < 100; i++) m.update(i * TREND_STEP_MS, { A: { value: 3.6 + (i % 10) / 100, stale: false } }, false);
    const r = m.view(99 * TREND_STEP_MS, []).rows.A;
    expect(r.trend).toHaveLength(TREND_SLOTS);
    expect(r.trend.filter((x) => x !== null).length).toBeGreaterThan(30);
    expect(r.min).toBeCloseTo(3.6, 5);
    expect(r.max).toBeCloseTo(3.69, 5);
  });
  it('logs a stale episode once and clears the displayed value on invalid input', () => {
    const m = new SysMonitor([spec('A', L)]);
    const stale = { A: { value: 4.5, stale: true } };
    m.update(1000, { A: { value: 4.5, stale: false } }, false);
    expect(m.update(2000, stale, false)).toHaveLength(1);
    expect(m.update(3000, stale, false)).toEqual([]);
    m.update(4000, { A: { value: NaN, stale: false } }, false);
    expect(m.view(4000, []).rows.A.v).toBeNull();
  });

  it('retains row order within a severity and dates each change of severity', () => {
    const m = new SysMonitor([spec('B', L), spec('A', L)]);
    const caution = { value: 4.35, stale: false };
    const warning = { value: 4.5, stale: false };
    m.update(1000, { B: caution, A: warning }, false);
    m.update(2000, { B: warning, A: warning }, false);
    expect(m.view(2000, []).master.items).toMatchObject([
      { mnemonic: 'B', since: 2000 }, { mnemonic: 'A', since: 1000 },
    ]);
  });

  it('reassesses the current reading immediately when limits change', () => {
    const m = new SysMonitor([spec('A', L)]);
    const samples = { A: { value: 4.1, stale: false } };
    m.update(1000, samples, false);
    m.setSpecs([spec('A', { redHigh: 4 })]);
    expect(m.view(1000, []).rows.A).toMatchObject({ v: 4.1, state: 'warning' });
    expect(m.update(2000, samples, false)).toEqual([]);
  });

  it('includes the ten-minute boundary, expires older samples and counts unsampled live extrema', () => {
    const m = new SysMonitor([spec('A', null)]);
    const read = (t: number, value: number) => m.update(t, { A: { value, stale: false } }, false);
    read(0, 1);
    read(10_000, 2);
    read(25_000, 3);
    read(609_000, 4);
    read(610_000, 5);
    const row = m.view(610_000, []).rows.A;
    expect(row.trend.slice(0, 3)).toEqual([2, 3, null]);
    expect(row.trend.at(-1)).toBe(4);
    expect(row.min).toBe(2);
    expect(row.max).toBe(5);
  });

  it('orders the master caution worst first', () => {
    const m = new SysMonitor([spec('A', L), spec('B', L)]);
    m.update(1000, { A: { value: 4.35, stale: false }, B: { value: 4.5, stale: false } }, false);
    const v = m.view(1000, []);
    expect(v.master.items.map((i) => i.mnemonic)).toEqual(['B', 'A']);
  });
});

describe('buildEventLog', () => {
  const ev = (t: number, kind: string, detail: any = {}, target = 'sim') => ({ t, kind, target, detail });
  it('says what happened in the command queue, but not twice what the command itself logs', () => {
    const q = (t: number, detail: any) => ev(t, 'command_queue', { name: 'PING', position: 'COMMS', ...detail });
    const log = buildEventLog([
      q(1, { action: 'add' }), q(2, { action: 'send', auto: true }), q(3, { action: 'done', auto: true }), q(4, { action: 'pause', auto: true, reason: 'PING got no answer in 20 s' }),
      q(5, { action: 'expire', auto: true }), q(6, { action: 'remove', refused: 'no such command in the queue', name: undefined }), q(7, { action: 'pause', name: undefined, reason: null }),
    ], 'sim', () => 'X');
    expect(log.map((e) => [e.tag, e.level, e.text])).toEqual([
      ['queue', 'info', 'Queue paused by COMMS'], ['queue', 'caution', 'Queue: remove refused: no such command in the queue'], ['queue', 'caution', 'PING expired in the queue'],
      ['queue', 'caution', 'Queue paused: PING got no answer in 20 s'], ['queue', 'info', 'PING queued by COMMS']]);
  });
  it('builds newest first, at most 12, from the kinds a console shows', () => {
    const events = [
      ev(1, 'mode_changed', { mode: 'SAFE' }),
      ev(2, 'command_sent', { commandId: 5, name: 'SET_MODE', sends: 1 }),
      ev(3, 'verification', { commandId: 5, stage: 'accepted', reason: 'NONE' }),
      ev(4, 'verification', { commandId: 5, stage: 'completed', reason: 'NONE' }),
      ev(5, 'verification', { commandId: 6, stage: 'rejected', reason: 'BAD_STATE' }),
      ev(6, 'sys_event', { kind: 'LIMIT', level: 'caution', tag: 'BATT_T', text: 'BATT_T 41.2 degC above yellow high 40.0 degC' }),
      ev(7, 'contact_changed', { contact: 'YES' }),
      ev(8, 'contact_changed', { contact: 'NO' }),
      ev(9, 'target_disconnected'),
      ev(10, 'target_connected'),
      ev(11, 'hello'),
      ev(12, 'sys_event', { kind: 'LIMIT', level: 'clear', tag: 'BATT_T', text: 'BATT_T back within limits' }),
      ev(13, 'mode_changed', { mode: 'NOMINAL' }, 'phone'),
    ];
    const log = buildEventLog(events, 'sim', (id) => (id === 5 ? 'SET_MODE' : 'PING'));
    expect(log.map((e) => e.t)).toEqual([12, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
    expect(log[0].text).toBe('BATT_T back within limits');
    expect(log.find((e) => e.t === 5)!.text).toBe('PING rejected (bad state)');
    expect(log.find((e) => e.t === 7)!.text).toMatch(/^AOS/);
    expect(log.find((e) => e.t === 8)!.text).toMatch(/^LOS/);
    expect(log.some((e) => e.t === 13)).toBe(false);
    expect(buildEventLog(events, 'sim', () => 'X', 3)).toHaveLength(3);
  });
  it('cuts the events of the commands set aside on their own, so that they push no other event out', () => {
    const names = ['PING', 'CAPTURE', 'SET_MODE', 'SET_OVERRIDE', 'SET_OVERRIDE', 'SET_OVERRIDE'];
    const events = names.map((name, i) => ev(i, 'command_sent', { commandId: i, name, sends: 1 }));
    const aside = (n: string) => n === 'SET_OVERRIDE';
    expect(buildEventLog(events, 'sim', () => 'X', 2, aside).map((e) => e.t)).toEqual([5, 4, 2, 1]);
    expect(buildEventLog([...events, ev(9, 'verification', { commandId: 5, stage: 'completed' })], 'sim', () => 'SET_OVERRIDE', 2, aside).map((e) => e.t)).toEqual([9, 5, 2, 1]);
  });
  it('marks what is about a command of the instructor, and cuts it on its own', () => {
    const sent = (t: number, role: string) => ev(t, 'command_sent', { commandId: t, name: 'PING', sends: 1, role });
    const events = [sent(1, 'operator'), sent(2, 'instructor'), ev(3, 'command_refused', { commandId: 9, name: 'PING', reason: 'no link', role: 'instructor' }),
      ev(4, 'verification', { commandId: 2, stage: 'completed' }), ev(5, 'uplink_outcome', { commandId: 2, outcome: 'unknown', reason: 'no answer' }), ev(6, 'verification', { commandId: 1, stage: 'completed' })];
    const log = (max: number) => buildEventLog(events, 'sim', () => 'PING', max, undefined, (id) => (id === 2 ? 'instructor' : 'operator'));
    expect(log(12).map((e) => [e.t, e.by])).toEqual([[6, undefined], [5, 'instructor'], [4, 'instructor'], [3, 'instructor'], [2, 'instructor'], [1, undefined]]);
    expect(log(2).filter((e) => !e.by).map((e) => e.t)).toEqual([6, 1]);
  });
  it('skips automatic commands and unknown kinds', () => {
    const events = [ev(1, 'command_sent', { commandId: 9, name: 'SET_TIME', sends: 1, auto: true }), ev(2, 'verification', { commandId: 9, stage: 'completed' }), ev(3, 'schedule_sent')];
    expect(buildEventLog(events, 'sim', () => null)).toEqual([]);
  });
});

describe('systems.json limits', () => {
  const defs = sysRowDefs(raw as any);
  it('every limited row is ordered and inside its display range', () => {
    const limited = defs.filter((d) => d.limits);
    expect(limited.length).toBeGreaterThan(10);
    for (const d of limited) {
      const l = d.limits!;
      const seq = [l.min, l.redLow, l.yellowLow, l.yellowHigh, l.redHigh, l.max].filter((x): x is number => typeof x === 'number');
      expect(seq, d.mnemonic).toEqual([...seq].sort((a, b) => a - b));
    }
  });
  it('mnemonics are unique and the env override replaces a row limit', () => {
    expect(new Set(defs.map((d) => d.mnemonic)).size).toBe(defs.length);
    const forced = sysRowDefs(raw as any, { EPS_LOAD: { yellowHigh: 0.01, redHigh: 50, min: 0, max: 5 } });
    expect(forced.find((d) => d.mnemonic === 'EPS_LOAD')!.limits!.yellowHigh).toBe(0.01);
    expect(defs.find((d) => d.mnemonic === 'EPS_LOAD')!.limits!.yellowHigh).toBe(3);
  });
  it('packet and frame age raise no limit event outside contact, and do in contact', () => {
    const A = { yellowHigh: 2, redHigh: 3, min: 0, max: 4 };
    const m = new SysMonitor([spec('PKT_AGE', A), spec('FRM_AGE', A)]);
    expect(m.update(1000, { PKT_AGE: { value: 0.4, stale: false }, FRM_AGE: { value: 0.4, stale: false } }, false, false)).toEqual([]);
    expect(m.update(2000, { PKT_AGE: { value: 30, stale: false }, FRM_AGE: { value: 30, stale: false } }, false, true)).toEqual([]);
    expect(m.update(3000, { PKT_AGE: { value: 0.4, stale: false }, FRM_AGE: { value: 0.4, stale: false } }, false, false)).toEqual([]);
    const ev = m.update(4000, { PKT_AGE: { value: 3.5, stale: false }, FRM_AGE: { value: 0.4, stale: false } }, false, false);
    expect(ev.map((e) => [e.kind, e.level, e.tag])).toEqual([['LIMIT', 'warning', 'PKT_AGE']]);
  });
});
