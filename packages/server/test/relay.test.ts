import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KLSAT_TLE, OrbitModel } from '@klgs/passes';
import { nadirBody } from '@klgs/space-link';
import type { Relay } from '@klgs/space-link';
import { Ground } from '../src/ground';
import { relaysOf } from '../src/run';
import { RadioLink } from '../src/radioLink';
import { CADU_LENGTH } from '../src/spaceLink';

const fixtures = JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/protocol/hello-fixtures.json'), 'utf8')) as { name: string; text: string }[];
const named = (name: string) => JSON.parse(fixtures.find((f) => f.name === name)!.text);
const model = new OrbitModel(KLSAT_TLE), START = Date.UTC(2026, 11, 19, 6);
const dir = mkdtempSync(join(tmpdir(), 'klsat-relay-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const relay = (lonDeg: number): Relay => ({
  id: 'east', name: 'Relay East', lonDeg, terminal: { latDeg: 0, lonDeg, altM: 0 }, fieldOfViewDeg: 10.5,
  forward: { eirpDbw: 48.5 }, return: { gOverTDbK: 8.5 }, feeder: { forwardCn0DbHz: 90, returnCn0DbHz: 90 }, extraLossDb: 1,
});
const use = (id: unknown) => ({ type: 'station_relay', relay: id }) as Parameters<Ground['handleMessage']>[1];

/** Turns body axes so that the craft points to nadir: the quaternion of the inverse of `nadirBody`. */
function nadirQ(s: { rKm: [number, number, number]; vKmS: [number, number, number] }): number[] {
  // Rows of the matrix from inertial to body are found by turning each inertial axis.
  const [x, y, z] = ([[1, 0, 0], [0, 1, 0], [0, 0, 1]] as [number, number, number][]).map((e) => nadirBody(s, e)) as unknown as [number[], number[], number[]];
  // Columns of inertial-to-body are x, y, z, so body-to-inertial has them as rows.
  const m = [x, y, z], w = Math.sqrt(Math.max(0, 1 + m[0]![0]! + m[1]![1]! + m[2]![2]!)) / 2;
  if (w > 1e-3) return [(m[2]![1]! - m[1]![2]!) / (4 * w), (m[0]![2]! - m[2]![0]!) / (4 * w), (m[1]![0]! - m[0]![1]!) / (4 * w), w];
  const i = [0, 1, 2].reduce((a, b) => (m[b]![b]! > m[a]![a]! ? b : a), 0), j = (i + 1) % 3, k = (i + 2) % 3;
  const n = Math.sqrt(1 + m[i]![i]! - m[j]![j]! - m[k]![k]!) / 2, q = [0, 0, 0, 0];
  q[i] = n; q[j] = (m[j]![i]! + m[i]![j]!) / (4 * n); q[k] = (m[k]![i]! + m[i]![k]!) / (4 * n); q[3] = (m[k]![j]! - m[j]![k]!) / (4 * n);
  return q;
}

let runs = 0;
function rig(relays: Relay[] | undefined = [relay(60)], hello = 'hello-sim-klsat-2') {
  let t = START;
  const g = new Ground({ sessionsDir: join(dir, String(runs++)), schedulesDir: join(__dirname, '..', 'schedules'), port: 0, hosts: [], liveSchedule: true, ootkVersion: 'test', now: () => t, relays });
  const h = named(hello); h.capabilities.link = { ...named('hello-sim-link-listens-always').capabilities.link, listensAlways: true };
  const sent: unknown[] = [], order: string[] = [];
  g.flightConnected('sim', { send: (d: unknown) => {
    order.push(typeof d === 'string' ? JSON.parse(d).action ?? JSON.parse(d).type : 'frame');
    if (typeof d !== 'string') sent.push(d);
    else if (JSON.parse(d).type === 'link_reset') queueMicrotask(() => g.flightText('sim', JSON.stringify({ type: 'link_reset_ack', ok: true })));
  }, close: () => undefined } as never);
  g.flightText('sim', JSON.stringify(h));
  g.handleMessage('instructor', { type: 'link_mode', mode: 'MISSION' } as never);
  const { current, currentMeta } = (g.snapshot('instructor', 0, 'FLIGHT').instructor!.schedule as any);
  const rig = {
    g, sent, order, startMs: current.startUtcMs as number, passes: currentMeta.passes as { aosS: number; losS: number }[],
    now: () => t,
    get radio(): RadioLink { return (g as any).t.sim.radio; },
    fly(utcMs: number, o: object = {}) {
      const e = model.sat.eci(new Date(utcMs))!, rKm: [number, number, number] = [e.position.x, e.position.y, e.position.z], vKmS: [number, number, number] = [e.velocity.x, e.velocity.y, e.velocity.z];
      g.flightText('sim', JSON.stringify({ type: 'sim_state', utcMs, rate: 1, linkMode: 'MISSION', transmitting: true, downlinkBitRateBps: 8000, rKm, vKmS, q: nadirQ({ rKm, vKmS }), ...o }));
      t += 200;
    },
    view: () => g.snapshot('operator', 0, 'FLIGHT').view!,
    refusal: () => g.snapshot('operator', 0, 'FLIGHT').view!.refuseReason,
    /** A time without any pass at which `test` holds. */
    find(test: () => boolean): number {
      for (let s = 0; s < 20_000; s += 60) {
        if (rig.passes.some((p) => s > p.aosS - 120 && s < p.losS + 120)) continue;
        rig.fly(rig.startMs + s * 1000); if (test()) return rig.startMs + s * 1000;
      }
      throw new Error('no such time');
    },
  };
  return rig;
}
const only = (r: ReturnType<typeof rig>) => r.view().relays![0]!;

describe('a relay spacecraft in a ground session', () => {
  it('is in the view only when there is one', () => {
    const none = rig([]); none.fly(none.startMs); expect(none.view()).not.toHaveProperty('relays');
    expect(none.g.handleMessage('operator', use('east'), 'COMMS')).toBe('there is no such relay spacecraft');
    const r = rig(); r.fly(r.startMs); expect(only(r)).toMatchObject({ id: 'east', name: 'Relay East', inUse: false, state: 'none' });
  });

  it('is chosen by COMMS, FLIGHT and the instructor only', () => {
    const r = rig(); r.fly(r.startMs);
    for (const p of ['CYBER', 'WALL'] as const) expect(r.g.handleMessage('operator', use('east'), p)).not.toBeNull();
    for (const bad of ['west', 7, undefined]) expect(r.g.handleMessage('operator', use(bad), 'COMMS')).not.toBeNull();
    expect(only(r).inUse).toBe(false);
    expect(r.g.handleMessage('operator', use('east'), 'COMMS')).toBeNull(); expect(only(r).inUse).toBe(true);
    expect(r.g.handleMessage('operator', use(null), 'FLIGHT')).toBeNull(); expect(only(r).inUse).toBe(false);
  });

  it('commands a craft that no site can see, and hears its slow telemetry', async () => {
    const r = rig(); await Promise.resolve();
    r.fly(r.startMs); r.g.handleMessage('operator', use('east'), 'COMMS');
    const at = r.find(() => { const e = only(r).expected; return !!e && e.forward.marginDb > 4 && e.return.marginDb > 1; });
    r.g.handleMessage('operator', use(null), 'COMMS'); expect(r.refusal()).toMatch(/no contact/);
    r.g.handleMessage('operator', use('east'), 'COMMS'); expect(r.refusal()).toBeNull();
    expect(r.view().radio!.state).toBe('none'); expect(only(r)).toMatchObject({ state: 'locked', isInView: true });
    const { passes } = r.radio, count = (d: 'up' | 'down') => Array.from({ length: 20 }, () => passes.call(r.radio, d)).filter(Boolean).length;
    expect(count('up')).toBe(20); expect(count('down')).toBeGreaterThanOrEqual(19);
    // The craft is where the ground expects it and points to nadir, so the reading is the expected one.
    expect(only(r).marginDb).toBeCloseTo(only(r).expected!.return.marginDb, 1);
    // At the usual low rate the same signal is too weak.
    r.fly(at, { downlinkBitRateBps: 125_000 }); expect(only(r).state).toBe('weak'); expect(count('down')).toBe(0); expect(count('up')).toBe(20);
  });

  it('holds the frames for the time that the signal is on its way, in both directions', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const r = rig(); await Promise.resolve();
      r.fly(r.startMs); r.g.handleMessage('operator', use('east'), 'COMMS');
      r.find(() => { const e = only(r).expected; return !!e && e.forward.marginDb > 4 && e.return.marginDb > 2; });
      const { delayMs } = only(r); expect(delayMs!).toBeGreaterThan(230); expect(delayMs!).toBeLessThan(275);
      const before = r.sent.length;
      expect(r.g.command('operator', { type: 'command', name: 'PING' } as never, { expedited: true } as never)!.stage).toBe('sent');
      expect(r.sent.length).toBe(before); vi.advanceTimersByTime(delayMs! - 5); expect(r.sent.length).toBe(before);
      vi.advanceTimersByTime(10); expect(r.sent.length).toBe(before + 1);
      // A release that follows a command at once reaches the craft after it.
      const from = r.order.length;
      r.g.command('operator', { type: 'command', name: 'PING' } as never, { expedited: true } as never);
      (r.g as any).applyHold((r.g as any).t.sim, { state: (r.g as any).t.sim.hold, send: { type: 'contact_instruction', action: 'RELEASE' } });
      expect(r.order.length).toBe(from); vi.advanceTimersByTime(delayMs! + 5); expect(r.order.slice(from)).toEqual(['frame', 'RELEASE']);
      // A frame that is on its way when the craft stops sending still arrives, and one sent in silence never does.
      const { link } = (r.g as any).t.sim.space, heard = vi.spyOn(link, 'receive'), nowMs = r.radio.missionTimeMs;
      const cadu = new Uint8Array(CADU_LENGTH); cadu.set([0x1a, 0xcf, 0xfc, 0x1d]);
      r.g.flightBinary('sim', cadu); r.fly(nowMs, { transmitting: false }); r.g.flightBinary('sim', cadu); r.fly(nowMs);
      expect(heard).not.toHaveBeenCalled(); vi.advanceTimersByTime(delayMs! + 5);
      expect(heard.mock.calls.map((c) => (c[1] as number) < 0.1)).toEqual([true, false]);
      // What the craft says about a contact takes the same time.
      const asleep = () => (r.g as any).t.sim.sleeping as boolean;
      r.g.flightText('sim', JSON.stringify({ type: 'sleep_notice', reason: 'released' })); expect(asleep()).toBe(false);
      vi.advanceTimersByTime(delayMs! + 5); expect(asleep()).toBe(true);
      // T1 allows for the way there and back and for two frames of 1.115 s.
      expect(r.radio.answerDelayMs).toBeCloseTo(2 * delayMs! + 2230, -1);
      // The frames take as long when the mission time runs faster; the way gets shorter.
      r.fly(r.radio.missionTimeMs, { rate: 60 }); expect(r.radio.answerDelayMs).toBeCloseTo((2 * only(r).delayMs!) / 60 + 2230, -1);
    } finally { vi.useRealTimers(); }
  });

  it('has nothing on its way at a site, so frames go out at once and T1 is as set', () => {
    const r = rig(); r.fly(r.startMs, { downlinkBitRateBps: 125_000 });
    expect(r.radio.delayMs).toBe(0); expect(r.radio.answerDelayMs).toBe(0);
  });

  it('gives no signal and takes no command behind Earth, and says when it sees the craft again', () => {
    const r = rig(); r.fly(r.startMs); r.g.handleMessage('operator', use('east'), 'COMMS');
    const at = r.find(() => !only(r).isInView);
    expect(only(r)).toMatchObject({ state: 'none', expected: null, delayMs: null }); expect(r.refusal()).toMatch(/no contact/);
    expect(r.g.snapshot('instructor', 0, 'FLIGHT').view).toBeDefined(); expect(r.radio.truthView().relay).toMatchObject({ isInView: false, upMarginDb: null, downMarginDb: null });
    const { fromMs, toMs } = only(r).window!; expect(fromMs).toBeGreaterThan(at); expect(toMs - fromMs).toBeGreaterThan(40 * 60_000);
    r.fly(fromMs - 5_000); expect(only(r).isInView).toBe(false); r.fly(fromMs + 5_000); expect(only(r).isInView).toBe(true);
    expect(only(r).window!.toMs).toBeCloseTo(toMs, -4);
    r.fly(toMs + 5_000); expect(only(r).isInView).toBe(false);
  });

  it('expects what the published radio gives and not what the craft really does', () => {
    const r = rig(); r.fly(r.startMs); r.g.handleMessage('operator', use('east'), 'COMMS');
    const at = r.find(() => (only(r).expected?.return.marginDb ?? 0) > 1), { expected } = only(r);
    expect(expected!.bitRateBps).toBe(8000);
    // Without a signal the usual rate of 1 Mbit/s stands: 10 log10(125) dB less.
    r.fly(at, { transmitting: false }); expect(only(r)).toMatchObject({ state: 'none', marginDb: null, expected: { bitRateBps: 1e6 } });
    expect(only(r).expected!.return.marginDb).toBeCloseTo(expected!.return.marginDb - 20.97, 1);
  });

  it('expects telemetry at the low rate while a silent craft last reported that one', async () => {
    const r = rig(); await Promise.resolve();
    r.fly(r.startMs); r.g.handleMessage('operator', use('east'), 'COMMS');
    r.fly(r.find(() => only(r).isInView), { transmitting: false });
    const { bitRateBps, lowBitRateBps } = named('hello-sim-klsat-2').craft.radio.downlink; expect(lowBitRateBps).toBeLessThan(bitRateBps);
    expect(r.radio.relayViews()[0]!.expected!.bitRateBps).toBe(bitRateBps);
    const low = r.radio.relayViews('LOW')[0]!.expected!; expect(low.bitRateBps).toBe(lowBitRateBps);
    expect(low.return.marginDb).toBeGreaterThan(r.radio.relayViews()[0]!.expected!.return.marginDb);
    // This craft has no relay rate, so that setting changes nothing.
    expect(r.radio.relayViews('RELAY')[0]!.expected!.bitRateBps).toBe(bitRateBps); expect(r.view().radio).not.toHaveProperty('relayBitRateBps');
  });

  it('gives the prediction and the longer waiting times of the relay rate', () => {
    const r = rig(undefined, 'hello-sim-klsat-2-relay-rate'); r.fly(r.startMs); r.g.handleMessage('operator', use('east'), 'COMMS');
    const at = r.find(() => (only(r).expected?.return.marginDb ?? 0) > 1), frameMs = 1115;
    expect(r.view().radio).toMatchObject({ relayBitRateBps: 8000 });
    // A piece of a picture waits for telemetry and playback; many pieces wait longer, but not without end.
    const extra = (octets: number) => r.radio.pictureDelayMs(octets) - r.radio.answerDelayMs;
    expect(extra(0)).toBeCloseTo(12 * frameMs, -2); expect(extra(5000)).toBeCloseTo(32 * frameMs, -2); expect(extra(4e6)).toBe(300_000);
    r.fly(at, { transmitting: false }); expect(r.radio.relayViews('RELAY')[0]!.expected!.bitRateBps).toBe(8000);
    r.fly(at, { downlinkBitRateBps: 125_000 }); expect(extra(5000)).toBe(0);
  });

  it('refuses a command on the radio path when the last report of the craft still came over the cable', () => {
    const r = rig(); r.fly(r.startMs); r.g.handleMessage('operator', use('east'), 'COMMS'); r.find(() => only(r).isInView); r.g.handleMessage('operator', use(null), 'COMMS');
    vi.spyOn((r.g as any).t.sim.tm, 'linkMode').mockReturnValue('ENGINEERING');
    expect(r.refusal()).toMatch(/no contact/);
    r.g.handleMessage('operator', use('east'), 'COMMS'); expect(r.refusal()).toBeNull();
  });

  it('calls telemetry old only after the time that the slow frames take', () => {
    const r = rig(undefined, 'hello-sim-klsat-2-relay-rate'); r.fly(r.startMs); r.g.handleMessage('operator', use('east'), 'COMMS');
    const at = r.find(() => only(r).isInView), { tm } = (r.g as any).t.sim, limitMs = 3000 + r.radio.answerDelayMs;
    expect(limitMs).toBeGreaterThan(5500); expect(limitMs).toBeLessThan(6000);
    const isStaleAfter = (ms: number, downlinkBitRateBps: number) => {
      tm.receive({ kind: 'attitude', seq: 1, utcMs: at, playback: false, q: [0, 0, 0, 1], source: 2, quality: 0, sampleAgeMs: 0 }, r.now());
      for (let t = 0; t < ms; t += 200) r.fly(at, { downlinkBitRateBps });
      return { age: tm.age('attitude').stale, view: r.view().attitude!.stale };
    };
    expect(isStaleAfter(4800, 8000)).toEqual({ age: false, view: false }); expect(isStaleAfter(6200, 8000)).toEqual({ age: true, view: true });
    expect(isStaleAfter(4800, 1_000_000)).toEqual({ age: true, view: true });
  });

  it('leaves the frames that a site can read, and only those, to the record of the site', async () => {
    // This relay sees the craft during passes of the site.
    const r = rig([relay(-90)]); await Promise.resolve();
    r.fly(r.startMs); r.g.handleMessage('operator', use('east'), 'COMMS');
    const both = () => only(r).isInView && r.view().radio!.state === 'locked';
    const at = r.passes.flatMap((p) => Array.from({ length: 12 }, (_, i) => r.startMs + (p.aosS + ((i + 1) * (p.losS - p.aosS)) / 13) * 1000)).find((ms) => { r.fly(ms); return both(); });
    expect(at).toBeDefined();
    const record = vi.spyOn((r.radio as any).unit.contacts, 'frameReceived'), commands = vi.spyOn((r.radio as any).unit.contacts, 'commandSent');
    const ping = { type: 'command', name: 'PING', expedited: true } as never;
    expect(r.g.handleMessage('operator', ping, 'FLIGHT')).toBeNull(); expect(r.view().timeline.some((c) => c.name === 'PING')).toBe(true); expect(commands).not.toHaveBeenCalled();
    r.g.handleMessage('operator', use(null), 'COMMS'); expect(r.g.handleMessage('operator', ping, 'FLIGHT')).toBeNull(); expect(commands).toHaveBeenCalledTimes(1);
    r.g.handleMessage('operator', use('east'), 'COMMS');
    // At the usual rate the relay cannot read the craft, but the site can.
    r.fly(at!, { downlinkBitRateBps: 1_000_000 }); expect(only(r).state).not.toBe('locked'); expect(r.view().radio!.state).toBe('locked'); expect(r.radio.isTwoWay).toBe(true);
    r.radio.frameReceived(1, 0); expect(record).toHaveBeenCalledTimes(1);
    r.radio.setNoise('down', 60); r.fly(at!, { downlinkBitRateBps: 1_000_000 }); expect(r.view().radio!.state).not.toBe('locked'); expect(r.radio.isTwoWay).toBe(false);
    r.radio.frameReceived(1, 0); expect(record).toHaveBeenCalledTimes(1);
  });

  it('comes from a file with one description or a list', () => {
    const file = join(dir, 'relays.json'), put = (v: unknown) => { writeFileSync(file, JSON.stringify(v)); return () => relaysOf(file); };
    expect(put(relay(60))()).toEqual([relay(60)]); expect(put([relay(60)])()).toEqual([relay(60)]);
    expect(put([relay(60), relay(70)])).toThrow('same id'); expect(put([relay(60), {}])).toThrow('relay 2 is not a complete description');
  });

  it('is still in use after a restart', () => {
    const r = rig(); r.fly(r.startMs); expect(r.radio.snapshot()).not.toHaveProperty('relay');
    r.g.handleMessage('operator', use('east'), 'COMMS'); const saved = r.radio.snapshot(); expect(saved.relay).toBe('east');
    const { craft } = r.radio, meta = r.g.snapshot('instructor', 0, 'FLIGHT').instructor!.schedule as any;
    const again = (relays: Relay[]) => new RadioLink(craft, 'again', () => meta.currentMeta, () => START, saved, undefined, undefined, [], undefined, relays).snapshot().relay;
    expect(again([relay(60)])).toBe('east'); expect(again([])).toBeUndefined();
  });
});
