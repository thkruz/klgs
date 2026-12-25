import { describe, expect, it } from 'vitest';
import { MAX_FINDINGS, MAX_FINDING_CHANNELS, MAX_FINDING_REASON, MAX_FINDING_TEXT, MAX_FINDING_TITLE } from '../src/api';
import type { ConsolePosition, Role } from '../src/api';
import { Findings } from '../src/findings';

const rig = () => {
  const h = { t: 1000 }, book = new Findings(() => h.t);
  const act = (m: object, position: ConsolePosition = 'ANALYSIS', role: Role = 'operator') => book.act(role, position, { type: 'finding', ...m }, 'sim');
  return { h, book, act, add: (more: object = {}) => act({ action: 'add', title: 'Battery drain', text: 'The battery loses more in shadow than planned.', ...more }), last: () => book.view()[0] };
};

describe('findings of the analysis', () => {
  it('keeps what was concluded, about when and from which channels', () => {
    const r = rig();
    expect(r.add({ title: '  Battery drain ', period: { fromMs: 100, toMs: 200 }, channels: ['power.battery', 'power.battery', 'power.load'] })).toMatchObject({ entry: { action: 'add', id: 1, title: 'Battery drain' } });
    expect(r.last()).toEqual({
      id: 1, atMs: 1000, role: 'operator', position: 'ANALYSIS', title: 'Battery drain', text: 'The battery loses more in shadow than planned.', target: 'sim',
      period: { fromMs: 100, toMs: 200 }, channels: ['power.battery', 'power.load'], acknowledged: null, withdrawn: null,
    });
  });
  it('lets ANALYSIS write and withdraw, FLIGHT confirm, and the instructor do all', () => {
    const r = rig(); r.add();
    const before = r.book.snapshot();
    for (const p of ['FLIGHT', 'EPS', 'COMMS', 'PAYLOAD', 'CYBER', 'WALL'] as const) {
      expect(r.act({ action: 'add', title: 'x', text: 'y' }, p)).toMatchObject({ refused: expect.any(String), report: { kind: 'authority_refused', source: `operator at ${p}` } });
      expect(r.act({ action: 'withdraw', id: 1, reason: 'x' }, p)).toHaveProperty('report');
      if (p !== 'FLIGHT') expect(r.act({ action: 'acknowledge', id: 1 }, p)).toHaveProperty('report');
    }
    expect(r.act({ action: 'acknowledge', id: 1 })).toHaveProperty('report');
    expect(r.act({ action: '<anything>' }, 'EPS')).toMatchObject({ report: { text: 'Tried a finding action without the authority' } });
    expect(r.act({ action: '<anything>' })).toEqual({ refused: 'bad arguments' });
    expect(r.act({ action: 'add', title: 'x', text: 'y' }, 'WALL', 'instructor')).toHaveProperty('report');
    expect(r.book.snapshot()).toEqual(before);
    expect(r.act({ action: 'add', title: 'x', text: 'y' }, 'FLIGHT', 'instructor')).toHaveProperty('entry');
    r.h.t = 2000;
    expect(r.act({ action: 'acknowledge', id: 1 }, 'FLIGHT')).toEqual({ entry: { action: 'acknowledge', id: 1, role: 'operator', position: 'FLIGHT' } });
    expect(r.act({ action: 'acknowledge', id: 1 }, 'FLIGHT')).toEqual({ refused: 'finding 1 is already confirmed' });
    expect(r.book.view().at(-1)!.acknowledged).toEqual({ atMs: 2000, role: 'operator', position: 'FLIGHT' });
  });
  it('keeps a withdrawn finding with its reason, and changes it no more', () => {
    const r = rig(); r.add();
    expect(r.act({ action: 'withdraw', id: 1, reason: ' ' })).toHaveProperty('refused');
    r.act({ action: 'withdraw', id: 1, reason: 'the heater was on' });
    expect(r.last().withdrawn).toEqual({ atMs: 1000, role: 'operator', position: 'ANALYSIS', reason: 'the heater was on' });
    const before = r.book.snapshot();
    expect(r.act({ action: 'acknowledge', id: 1 }, 'FLIGHT')).toEqual({ refused: 'finding 1 is withdrawn' });
    expect(r.act({ action: 'withdraw', id: 1, reason: 'again' })).toHaveProperty('refused');
    for (const id of [2, '1', undefined]) expect(r.act({ action: 'withdraw', id, reason: 'x' })).toEqual({ refused: 'there is no such finding' });
    expect(r.book.snapshot()).toEqual(before);
  });
  it('refuses fields that are missing, too long or of a wrong kind', () => {
    const r = rig(), long = (n: number) => 'x'.repeat(n + 1);
    const bad = [
      { title: 7 }, { title: ' ' }, { title: long(MAX_FINDING_TITLE) }, { text: undefined }, { text: long(MAX_FINDING_TEXT) },
      { period: {} }, { period: 5 }, { period: { fromMs: 2, toMs: 2 } }, { period: { fromMs: 0, toMs: 1e16 } }, { period: { fromMs: NaN, toMs: 1 } },
      { channels: 'power' }, { channels: [1] }, { channels: ['a b'] }, { channels: ['<b>'] }, { channels: null }, { channels: Array.from({ length: MAX_FINDING_CHANNELS + 1 }, (_, i) => `c${i}`) },
    ];
    for (const more of bad) expect(r.add(more), JSON.stringify(more)).toHaveProperty('refused');
    expect(r.book.view()).toEqual([]);
    r.add(); expect(r.act({ action: 'withdraw', id: 1, reason: long(MAX_FINDING_REASON) })).toHaveProperty('refused');
  });
  it('refuses at the limit, and goes on from a snapshot', () => {
    const r = rig(); for (let i = 0; i < MAX_FINDINGS - 1; i++) r.add();
    const seen = r.book.view(), again = new Findings(() => 5000, r.book.snapshot());
    expect(r.add()).toHaveProperty('entry'); expect(r.add()).toHaveProperty('refused'); expect(seen).toHaveLength(MAX_FINDINGS - 1);
    expect(again.act('operator', 'ANALYSIS', { action: 'add', title: 'next', text: 'x' }, null)).toMatchObject({ entry: { id: MAX_FINDINGS } });
  });
});
