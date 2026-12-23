import { describe, expect, it } from 'vitest';
import { REPEAT_MS, SECURITY_LOG_SIZE, SecurityLog, attemptReport, seesSecurity } from '../src/security';
import type { SecurityReport } from '../src/security';
import type { CommandAttempt } from '../src/api';

const refused: SecurityReport = { kind: 'link_refused', level: 'caution', target: null, source: '192.0.2.7', text: 'wrong token' };
const rig = () => { const h = { t: 1000 }; return { h, log: new SecurityLog(() => h.t) }; };

describe('security log', () => {
  it('joins repeats into one row, and starts a new row for another source or after a pause', () => {
    const { h, log } = rig();
    expect(log.add(refused)).toMatchObject({ id: 1, atMs: 1000, count: 1 });
    h.t += REPEAT_MS; expect(log.add(refused)).toBeNull();
    h.t += REPEAT_MS; expect(log.add(refused)).toBeNull(); // measured from the last one, not the first
    expect(log.add({ ...refused, source: '192.0.2.8' })).toMatchObject({ id: 2 });
    expect(log.view().find((e) => e.id === 1)).toMatchObject({ atMs: 1000, lastAtMs: h.t, count: 3 });
    h.t += REPEAT_MS + 1; expect(log.add(refused)).toMatchObject({ id: 3, count: 1 });
  });
  it('one client that keeps trying does not push out the other rows', () => {
    const { h, log } = rig(); log.add({ ...refused, source: 'first' });
    for (let i = 0; i < SECURITY_LOG_SIZE * 2; i++) { h.t += 10; log.add(refused); }
    expect(log.view().map((e) => [e.source, e.count])).toEqual([['192.0.2.7', SECURITY_LOG_SIZE * 2], ['first', 1]]);
  });
  it('keeps a limited number and continues after a restart', () => {
    const { h, log } = rig();
    for (let i = 0; i <= SECURITY_LOG_SIZE; i++) log.add({ ...refused, source: String(i) });
    const again = new SecurityLog(() => h.t, log.snapshot());
    expect(again.view(999)).toHaveLength(SECURITY_LOG_SIZE); expect(again.view(999)).toEqual(log.view(999));
    expect(again.add({ ...refused, source: 'new' })!.id).toBe(SECURITY_LOG_SIZE + 2);
  });
  it('is for CYBER, FLIGHT and the instructor', () => {
    expect((['FLIGHT', 'EPS', 'COMMS', 'PAYLOAD', 'CYBER', 'ANALYSIS', 'WALL'] as const).filter((p) => seesSecurity('operator', p))).toEqual(['FLIGHT', 'CYBER']);
    expect(seesSecurity('instructor', 'EPS')).toBe(true); expect(seesSecurity('instructor', 'WALL')).toBe(false);
  });
});

describe('what a command attempt means for security', () => {
  const a: CommandAttempt = { atMs: 0, commandId: 1, name: 'PING', args: {}, channel: 'operator', resend: false, role: 'operator', position: 'CYBER', outcome: 'refused', rule: 'authority', reason: 'x' };
  it('a missing authority and an override count, ordinary commanding does not', () => {
    expect(attemptReport(a, 'sim')).toMatchObject({ kind: 'authority_refused', source: 'operator at CYBER', text: 'Tried PING without the authority' });
    expect(attemptReport({ ...a, outcome: 'sent', rule: undefined, holdOverride: 'low battery' }, 'sim')).toMatchObject({ kind: 'hold_override' });
    for (const rule of ['arguments', 'confirmation', 'hold', 'target'] as const) expect(attemptReport({ ...a, rule }, 'sim')).toBeNull();
    expect(attemptReport({ ...a, outcome: 'sent', rule: undefined }, 'sim')).toBeNull();
  });
  it('does not name an instructor command', () => { expect(attemptReport({ ...a, name: 'SET_FAULT', channel: 'instructor' }, 'sim')!.text).not.toMatch(/SET_FAULT/u); });
});
