import { describe, expect, it } from 'vitest';
import { RECORDED_SIZE, TREND_SIZE, TargetTelemetry } from '../src/telemetry';
import type { TelemetryHost, TelemetrySet, TelemetrySnapshot } from '../src/telemetry';
import type { LinkMode } from '../src/commanding';

interface Beacon { kind: 'beacon'; seq: number; utcMs: number; playback: boolean; visible: boolean; open: boolean; volts: number }
interface Probe { kind: 'probe'; seq: number; utcMs: number; playback: boolean; heat: number }
interface Reply { kind: 'reply'; seq: number; utcMs: number }
type TestPacket = Beacon | Probe | Reply;
type Kind = 'beacon' | 'probe';

/** A made-up mission: beacons carry the state, probes are a detail, replies are not telemetry. Sequence counts run from 0 to 9. */
const set: TelemetrySet<TestPacket, Kind, 'beacon'> = {
  kinds: { beacon: 'frame', probe: 'detail' }, stateKind: 'beacon',
  stream: (p) => ({ beacon: 1, probe: 2, reply: 3 })[p.kind],
  lostBetween: (a, b) => { const d = (b - a + 10) % 10; return d > 1 && d < 5 ? d - 1 : 0; },
  linkMode: (b) => (b.open ? 'ENGINEERING' : 'MISSION'),
  contact: (b) => ({ text: b.visible ? 'SEEN' : 'HIDDEN', yes: b.visible }),
  trend: (b) => ({ physical: b.volts, simulated: null, effective: b.volts }),
  notices: (p, before) => (p.kind === 'beacon' && before?.kind === 'beacon' && p.visible !== before.visible ? [{ kind: 'seen_changed', detail: { visible: p.visible } }] : []),
};

function rig(o: { everyKindIsFrame?: boolean; saved?: TelemetrySnapshot<TestPacket> } = {}) {
  const h = { t: 10_000, configured: 'MISSION' as LinkMode, events: [] as [string, unknown][] };
  const host: TelemetryHost = { now: () => h.t, staleAfterMs: () => 3000, configuredLinkMode: () => h.configured, event: (kind, detail) => { h.events.push([kind, detail]); }, everyKindIsFrame: o.everyKindIsFrame };
  const tm = new TargetTelemetry(set, host, o.saved); let seq = 0;
  const beacon = (x: Partial<Beacon> = {}): Beacon => ({ kind: 'beacon', seq: seq++ % 10, utcMs: h.t, playback: false, visible: true, open: false, volts: 7, ...x });
  const probe = (x: Partial<Probe> = {}): Probe => ({ kind: 'probe', seq: 0, utcMs: h.t, playback: false, heat: 20, ...x });
  return { h, tm, beacon, probe };
}

describe('last values and ages', () => {
  it('has nothing before the first packet', () => {
    const { tm } = rig();
    expect([tm.last('beacon'), tm.receivedAt('beacon'), tm.ageMs('beacon'), tm.frameAgeMs(), tm.value('volts'), tm.recordedAtMs]).toEqual([null, null, null, null, undefined, null]);
    expect(tm.stale()).toBe(true);
  });
  it('keeps the last live packet of each kind with its own age', () => {
    const { h, tm, beacon, probe } = rig(); const b = beacon(); const p = probe();
    tm.receive(b, h.t); h.t += 400; tm.receive(p, h.t); h.t += 100;
    expect(tm.last('beacon')).toBe(b); expect(tm.last('probe')).toBe(p);
    expect([tm.ageMs('beacon'), tm.ageMs('probe'), tm.receivedAt('probe'), tm.ageMs('beacon', h.t + 5)]).toEqual([500, 100, 10_400, 505]);
  });
  it('marks a reading stale by its own age, also while the state is fresh', () => {
    const { h, tm, beacon, probe } = rig(); expect(tm.age('probe')).toBeNull();
    tm.receive(probe(), h.t); h.t += 3000; expect(tm.age('probe')).toEqual({ ageMs: 3000, stale: false });
    h.t += 1; tm.receive(beacon(), h.t); expect(tm.age('probe')).toEqual({ ageMs: 3001, stale: true }); expect(tm.age('beacon')).toEqual({ ageMs: 0, stale: false });
    tm.connected(); expect(tm.age('probe', h.t + 9)).toEqual({ ageMs: 3010, stale: true });
  });
  it('does not take a recorded packet for a live one', () => {
    const { h, tm, beacon, probe } = rig(); tm.receive(probe({ playback: true }), h.t); tm.receive(beacon({ playback: true }), h.t);
    expect([tm.last('probe'), tm.last('beacon'), tm.frameAgeMs()]).toEqual([null, null, null]);
  });
  it('counts a detail as a sign of life only where the host says so', () => {
    for (const everyKindIsFrame of [false, true]) {
      const { h, tm, beacon, probe } = rig({ everyKindIsFrame }); tm.receive(beacon(), h.t); h.t += 1000; tm.receive(probe(), h.t); h.t += 10;
      tm.receive({ kind: 'reply', seq: 0, utcMs: h.t }, h.t);
      expect(tm.frameAgeMs()).toBe(everyKindIsFrame ? 10 : 1010);
    }
  });
  it('keeps the live numbers the host took from a packet', () => {
    const { h, tm, probe } = rig(); tm.receive(probe(), h.t, [{ id: 'heat', v: 20, pb: false }, { id: 'cold', v: 1, pb: false }]);
    h.t += 50; tm.receive(probe({ playback: true }), h.t, [{ id: 'heat', v: 90, pb: true }]); tm.receive(probe(), h.t, [{ id: 'cold', v: 2, pb: false }]);
    expect([tm.value('heat'), tm.value('cold')]).toEqual([{ v: 20, at: 10_000 }, { v: 2, at: 10_050 }]);
  });
  it('logs what the mission notices in live packets only', () => {
    const { h, tm, beacon } = rig(); tm.receive(beacon(), h.t); tm.receive(beacon({ visible: false }), h.t);
    tm.receive(beacon({ visible: true, playback: true }), h.t); tm.receive(beacon({ visible: false }), h.t);
    expect(h.events.filter(([k]) => k === 'seen_changed')).toEqual([['seen_changed', { visible: false }]]);
  });
});

describe('link mode and contact', () => {
  it('assumes the configured link mode until the spacecraft reports one, and keeps the report when it is old', () => {
    const { h, tm, beacon } = rig(); h.configured = 'ENGINEERING'; expect(tm.linkMode()).toBe('ENGINEERING');
    tm.receive(beacon(), h.t); h.t += 60_000; expect(tm.linkMode()).toBe('MISSION');
    tm.receive(beacon({ open: true }), h.t); h.configured = 'MISSION'; expect(tm.linkMode()).toBe('ENGINEERING');
  });
  it('has no contact on a new connection until the spacecraft reports its state there', () => {
    const { h, tm, beacon, probe } = rig(); tm.receive(beacon(), h.t); expect(tm.contact().yes).toBe(true);
    tm.connected(); expect(tm.contact()).toEqual({ text: 'NO SIGNAL', fresh: false, yes: false }); expect(tm.last('beacon')).not.toBeNull();
    tm.receive(probe(), h.t); tm.receive(beacon({ playback: true }), h.t); expect(tm.contact().yes).toBe(false);
    expect(new TargetTelemetry(set, { now: () => h.t, staleAfterMs: () => 3000, configuredLinkMode: () => 'MISSION', event: () => {} }, tm.snapshot()).contact().yes).toBe(false);
    tm.receive(beacon(), h.t); expect(tm.contact()).toEqual({ text: 'SEEN', fresh: true, yes: true });
  });
  it('has contact while the last state says so and is not too old', () => {
    const { h, tm, beacon, probe } = rig(); const none = { text: 'NO SIGNAL', fresh: false, yes: false };
    expect(tm.contact()).toEqual(none);
    tm.receive(beacon(), h.t); h.t += 3000; expect(tm.contact()).toEqual({ text: 'SEEN', fresh: true, yes: true });
    h.t += 1; tm.receive(probe(), h.t); expect(tm.contact()).toEqual(none); expect(tm.stale()).toBe(true);
    tm.receive(beacon({ visible: false }), h.t); expect(tm.contact()).toEqual({ text: 'HIDDEN', fresh: true, yes: false });
  });
});

describe('sequence gaps', () => {
  it('counts jumps in each stream, also for packets that are not telemetry', () => {
    const { h, tm, probe } = rig(); const reply = (seq: number): TestPacket => ({ kind: 'reply', seq, utcMs: 0 });
    for (const p of [reply(8), probe({ seq: 3 }), reply(9), reply(0), probe({ seq: 4 })]) tm.receive(p, h.t);
    expect(tm.sequenceGaps).toBe(0);
    tm.receive(reply(3), h.t); expect([tm.sequenceGaps, tm.packetsLost]).toEqual([1, 2]);
    tm.receive(reply(1), h.t); tm.receive(probe({ seq: 6, playback: true }), h.t); expect([tm.sequenceGaps, tm.packetsLost]).toEqual([2, 3]);
  });
  it('a spacecraft that started again lost nothing, but one that only reconnected did', () => {
    const { h, tm } = rig(); const reply = (seq: number): TestPacket => ({ kind: 'reply', seq, utcMs: 0 });
    tm.receive(reply(8), h.t); tm.connected(); tm.receive(reply(1), h.t); expect(tm.packetsLost).toBe(0);
    tm.receive(reply(3), h.t); expect(tm.packetsLost).toBe(1);
    tm.connected(); tm.receive(reply(6), h.t); expect([tm.sequenceGaps, tm.packetsLost]).toEqual([2, 3]);
    // the count runs over within one connection
    tm.receive(reply(9), h.t); tm.receive(reply(1), h.t); expect(tm.packetsLost).toBe(6);
  });
});

describe('recorded frames and the trend', () => {
  it('sorts by the stamp of the spacecraft and logs each playback once', () => {
    const { h, tm, beacon } = rig(); tm.receive(beacon({ utcMs: 5000 }), h.t); expect(tm.freshAfterRecorded).toBe(0);
    for (const utcMs of [3000, 1000]) { h.t += 5000; tm.receive(beacon({ utcMs, playback: true, volts: 3 }), h.t); }
    expect(tm.recorded.map((r) => r.utcMs)).toEqual([1000, 3000]); expect(tm.trend.map((x) => [x.t, x.effective, x.playback])).toEqual([[1000, 3, true], [3000, 3, true], [5000, 7, false]]);
    expect(h.events).toEqual([['playback_start', { utcMs: 3000 }]]); expect(tm.recordedAtMs).toBe(20_000);
    tm.receive(beacon(), h.t); tm.receive(beacon(), h.t); expect(tm.freshAfterRecorded).toBe(2);
    h.t += 5001; tm.receive(beacon({ utcMs: 2000, playback: true }), h.t); expect(tm.freshAfterRecorded).toBe(0); expect(h.events).toHaveLength(2);
  });
  it('drops the oldest above the limits', () => {
    const { h, tm, beacon } = rig(); for (let i = 0; i < TREND_SIZE + 5; i++) tm.receive(beacon({ utcMs: i, playback: true }), h.t);
    expect([tm.recorded.length, tm.recorded[0].utcMs, tm.trend.length, tm.trend[0].t]).toEqual([RECORDED_SIZE, TREND_SIZE + 5 - RECORDED_SIZE, TREND_SIZE, 5]);
  });
});

describe('snapshot', () => {
  it('goes through JSON and continues as if nothing happened', () => {
    const a = rig(); a.tm.receive(a.beacon({ playback: true, utcMs: 1 }), a.h.t); a.tm.receive(a.beacon({ seq: 3 }), a.h.t, [{ id: 'volts', v: 7, pb: false }]); a.tm.receive(a.probe(), a.h.t);
    const saved = a.tm.snapshot(); const text = JSON.stringify(saved); const b = rig({ saved: JSON.parse(text) });
    expect(b.tm.snapshot()).toEqual(saved);
    for (const x of [a, b]) { x.h.t = 11_000; x.tm.receive(a.beacon({ seq: 6, utcMs: 9, visible: false }), 11_000); }
    expect(b.tm.snapshot()).toEqual(a.tm.snapshot()); expect(b.tm.contact()).toEqual(a.tm.contact()); expect(b.tm.sequenceGaps).toBe(2);
    expect(b.h.events).toEqual([['seen_changed', { visible: false }]]);
    expect(JSON.stringify(saved)).toBe(text);
  });
  it('of an empty target restores to an empty target', () => {
    const saved = rig().tm.snapshot(); expect(rig({ saved: JSON.parse(JSON.stringify(saved)) }).tm.snapshot()).toEqual(saved);
  });
});
