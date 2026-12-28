import { describe, expect, it } from 'vitest';
import { buildTimeline, commandText, NO_RESPONSE_MS } from '../src/systems/timeline';
import type { CommandRecord } from '../src/api';

const rec = (id: number, stages: { stage: string; t: number; reason?: string | null }[], over: Partial<CommandRecord> = {}): CommandRecord => ({
  commandId: id, name: 'SET_MODE', opcode: 4, args: { mode: 2, engineeringIntervalS: 10 }, channel: 'operator', target: 'sim', issuedAtMs: stages[0].t,
  stage: stages[stages.length - 1].stage, reason: null, duplicate: false, sends: 1, payloadText: null, updatedAtMs: stages[stages.length - 1].t, sentBy: 'operator', sentAt: 'FLIGHT', stages, ...over,
});

describe('command timeline', () => {
  it('shows SENT, ACCEPTED, COMPLETED with times, name and parameters, role', () => {
    const rows = buildTimeline([rec(1, [{ stage: 'sent', t: 1000 }, { stage: 'accepted', t: 1200 }, { stage: 'completed', t: 1300 }], { sentBy: 'instructor' })], 2000);
    expect(rows).toHaveLength(1);
    expect(rows[0].chips.map((c) => [c.stage, c.t])).toEqual([['SENT', 1000], ['ACCEPTED', 1200], ['COMPLETED', 1300]]);
    expect(rows[0].text).toBe('SET_MODE mode=2 engineeringIntervalS=10');
    expect(rows[0].sentBy).toBe('instructor'); expect(rows[0].final).toBe('COMPLETED'); expect(rows[0].sentAtMs).toBe(1000);
  });
  it('cuts the commands of the instructor on their own, so that they push no operator command out', () => {
    const list = Array.from({ length: 9 }, (_, i) => rec(i, [{ stage: 'sent', t: i }], i > 2 ? { channel: 'instructor' } : {}));
    expect(buildTimeline(list, 10, 3).map((r) => r.commandId)).toEqual([8, 7, 6, 2, 1, 0]);
  });
  it('shows REJECTED with the reason in words', () => {
    const rows = buildTimeline([rec(2, [{ stage: 'sent', t: 1 }, { stage: 'accepted', t: 2 }, { stage: 'rejected', t: 3, reason: 'WRONG_MODE' }])], 10);
    expect(rows[0].final).toBe('REJECTED'); expect(rows[0].chips[2].reason).toBe('wrong mode');
  });
  it('shows a ground refusal with its reason', () => {
    const rows = buildTimeline([rec(3, [{ stage: 'sent', t: 1 }, { stage: 'refused', t: 1, reason: 'no contact (ground refused, MISSION link mode)' }])], 10);
    expect(rows[0].final).toBe('REFUSED'); expect(rows[0].chips[1].reason).toContain('no contact');
  });
  it('adds NO RESPONSE only when still at SENT after the timeout', () => {
    const r = rec(4, [{ stage: 'sent', t: 1000 }]);
    expect(buildTimeline([r], 1000 + NO_RESPONSE_MS - 1)[0].final).toBe('SENT');
    expect(buildTimeline([r], 1000 + NO_RESPONSE_MS)[0].final).toBe('SENT');
    expect(buildTimeline([r], 1101, 40, 100)[0].final).toBe('NO RESPONSE');
    const late = buildTimeline([r], 1000 + NO_RESPONSE_MS + 1)[0];
    expect(late.chips[1].t).toBe(1000 + NO_RESPONSE_MS);
    expect(late.final).toBe('NO RESPONSE'); expect(late.chips.map((c) => c.stage)).toEqual(['SENT', 'NO RESPONSE']);
    expect(buildTimeline([rec(5, [{ stage: 'sent', t: 1000 }, { stage: 'accepted', t: 1100 }])], 999999)[0].final).toBe('ACCEPTED');
  });
  it('is newest first, limited, flags automatic commands, and a duplicate stage chip is not repeated', () => {
    const recs = [1, 2, 3].map((i) => rec(i, [{ stage: 'sent', t: i }, { stage: 'completed', t: i + 1 }, { stage: 'completed', t: i + 2 }], i === 2 ? { auto: true } : {}));
    const rows = buildTimeline(recs, 100, 2);
    expect(rows.map((r) => r.commandId)).toEqual([3, 2]);
    expect(rows[1].auto).toBe(true); expect(rows[0].chips).toHaveLength(2);
  });
  it('commandText has no trailing space without arguments', () => { expect(commandText({ name: 'PING', args: {} })).toBe('PING'); });
  it('commandText names the equipment and its setting', () => {
    expect([[1, 1], [3, 1], [4, 0], [9, 3]].map(([item, setting]) => commandText({ name: 'SET_EQUIPMENT', args: { item, setting } }))).toEqual(['SET_EQUIPMENT HEATER ON', 'SET_EQUIPMENT DOWNLINK_RATE LOW', 'SET_EQUIPMENT CAMERA_COVER OPEN', 'SET_EQUIPMENT 9 3']);
  });
  it('commandText names the pointing target', () => { expect([0, 1, 2, 7].map((pointing) => commandText({ name: 'SET_POINTING', args: { pointing } }))).toEqual(['SET_POINTING OFF', 'SET_POINTING SUN', 'SET_POINTING NADIR', 'SET_POINTING 7']); });
});
