import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ground } from '../src/ground';
import { InterfaceStats, classifyAddress } from '@klgs/mission/interfaces';
import { SequenceCounter, encode } from '@klgs/mission-klsat/codec';
import dictionary from '@klgs/mission-klsat/protocol/dictionary.json';

describe('address classification (fake addresses only)', () => {
  it('names the class and never returns the address', () => {
    expect(classifyAddress('127.0.0.1', 'phone')).toBe('USB (adb reverse)');
    expect(classifyAddress('::ffff:127.0.0.1', 'phone')).toBe('USB (adb reverse)');
    expect(classifyAddress('::1', 'sim')).toBe('loopback');
    expect(classifyAddress('127.0.0.1', 'sim')).toBe('loopback');
    expect(classifyAddress('192.0.2.7', 'phone')).toBe('other');
    expect(classifyAddress('10.1.2.3', 'phone')).toBe('Wi-Fi LAN');
    expect(classifyAddress('::ffff:192.168.5.5', 'phone')).toBe('Wi-Fi LAN');
    expect(classifyAddress('172.16.0.9', 'phone')).toBe('Wi-Fi LAN');
    expect(classifyAddress('172.32.0.9', 'phone')).toBe('other');
    expect(classifyAddress('fe80::1', 'phone')).toBe('Wi-Fi LAN');
    expect(classifyAddress(undefined, 'phone')).toBe('other');
    const v = JSON.stringify(new InterfaceStats(() => 0).view([]));
    expect(v).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
  });
});

describe('InterfaceStats', () => {
  let t = 1_000_000;
  const s = new InterfaceStats(() => t);
  const get = (target: 'sim' | 'phone' = 'sim') => s.view([]).targets.find((x) => x.target === target)!;
  it('starts never connected, then connected with the address class', () => {
    expect(get().state).toBe('never');
    s.opened('sim', 'loopback'); s.hello('sim', { build: '0.1.0', protocol: 2, device: { manufacturer: 'Acme', model: 'X1' } });
    const v = get(); expect(v.state).toBe('connected'); expect(v.sinceMs).toBe(t); expect(v.address).toBe('loopback');
    expect(v.build).toBe('0.1.0'); expect(v.device).toBe('Acme X1'); expect(v.reconnects).toBe(0);
  });
  it('counts bytes, packets and per-APID rates over a short window', () => {
    for (let i = 0; i < 20; i++) { t += 500; s.packet('sim', i % 2 ? 1 : 3, 10); }
    const v = get();
    expect(v.packetsRx).toBe(20); expect(v.bytesRx).toBe(200);
    expect(v.apids.map((a) => a.apid)).toEqual([1, 3]);
    expect(v.apids[0].count).toBe(10); expect(v.apids[0].rateHz).toBeCloseTo(1, 0);
    expect(v.rateHz).toBeCloseTo(2, 0);
    expect(v.lastPacketMs).toBe(t);
    t += 11000;
    expect(get().apids[0].rateHz).toBe(0); expect(get().rateHz).toBe(0);
  });
  it('counts frame errors and keeps a last-minute count', () => {
    s.frameError('sim', 5); s.frameError('sim', 5);
    expect(get().frameErrors).toBe(2); expect(get().errorsLastMinute).toBe(2);
    t += 61000;
    expect(get().frameErrors).toBe(2); expect(get().errorsLastMinute).toBe(0);
  });
  it('counts sent bytes and commands; reset zeroes counters but keeps state and reconnects', () => {
    s.tx('sim', 12, true); s.tx('sim', 40, false);
    expect(get().bytesTx).toBe(52); expect(get().commandsTx).toBe(1);
    s.closed('sim', 'connection lost'); s.opened('sim', 'loopback');
    expect(get().reconnects).toBe(1);
    s.reset('sim');
    const v = get(); expect(v.packetsRx).toBe(0); expect(v.bytesTx).toBe(0); expect(v.frameErrors).toBe(0); expect(v.apids).toEqual([]);
    expect(v.state).toBe('connected'); expect(v.reconnects).toBe(1);
  });
  it('records the disconnect time and reason, preferring a noted reason', () => {
    s.noteReason('sim', 'disconnected by instructor'); s.closed('sim', 'connection lost');
    const v = get(); expect(v.state).toBe('disconnected'); expect(v.lastDisconnectReason).toBe('disconnected by instructor'); expect(v.lastDisconnectMs).toBe(t); expect(v.sinceMs).toBeNull();
  });
  it('counts consoles by role and position', () => {
    const c = s.view([{ role: 'instructor', position: 'FLIGHT' }, { role: 'operator', position: 'EPS' }, { role: 'operator', position: 'EPS' }, { role: 'operator', position: 'WALL' }]).consoles;
    expect(c.total).toBe(4); expect(c.byRole).toEqual({ operator: 3, instructor: 1 }); expect(c.byPosition).toEqual({ FLIGHT: 1, EPS: 2, WALL: 1 });
  });
});

describe('Ground interface hooks and instructor-only disconnect', () => {
  const dir = mkdtempSync(join(tmpdir(), 'klsat-if-'));
  let t = Date.UTC(2026, 11, 1, 12);
  const g = new Ground({ sessionsDir: dir, schedulesDir: join(__dirname, '..', 'schedules'), port: 0, hosts: [], liveSchedule: false, ootkVersion: 'test', now: () => t });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  let closed: { code: number; reason: string } | null = null;
  const link = { send: () => undefined, close: (code: number, reason: string) => { closed = { code, reason }; } };
  g.flightConnected('phone', link, '::ffff:127.0.0.1');
  g.flightText('phone', JSON.stringify({ type: 'hello', protocol: 1, target: 'phone', build: 'b1' }));
  const seq = new SequenceCounter();
  const iface = () => g.snapshot('operator', 0, 'FLIGHT').interfaces.targets.find((x) => x.target === 'phone')!;

  it('counts decoded packets and decode failures where the decoder detects them', () => {
    g.flightBinary('phone', encode({ kind: 'attitude', seq: seq.next(3), utcMs: t, playback: false, q: [0, 0, 0, 1], source: 2, quality: 0, sampleAgeMs: 0 }));
    g.flightBinary('phone', new Uint8Array([1, 2, 3]));
    const v = iface();
    expect(v.packetsRx).toBe(1); expect(v.frameErrors).toBe(1); expect(v.address).toBe('USB (adb reverse)'); expect(v.apids[0].apid).toBe(3);
  });
  it('only the instructor may disconnect or reset; the craft link is closed and the reason kept', () => {
    expect(g.handleMessage('operator', { type: 'iface_disconnect', target: 'phone' })).toBe('instructor only');
    expect(g.handleMessage('operator', { type: 'iface_reset', target: 'phone' })).toBe('instructor only');
    expect(closed).toBeNull(); expect(iface().packetsRx).toBe(1);
    expect(g.handleMessage('instructor', { type: 'iface_reset', target: 'phone' })).toBeNull();
    expect(iface().packetsRx).toBe(0);
    expect(g.handleMessage('instructor', { type: 'iface_disconnect', target: 'phone' })).toBeNull();
    expect(closed).toEqual({ code: 4010, reason: 'disconnected by instructor' });
    g.flightClosed('phone', link, 'closed (code 4010)');
    expect(iface().state).toBe('disconnected'); expect(iface().lastDisconnectReason).toBe('disconnected by instructor');
  });
  it('logs disconnect and reset in the event log', () => {
    const kinds = g.snapshot('instructor', 0, 'FLIGHT').instructor!.events.map((e) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(['iface_reset', 'iface_disconnect', 'target_disconnected', 'target_connected']));
  });
  it('names every APID in the packet dictionary and keeps the number of an unknown one', () => {
    const apids = Object.entries(dictionary.apids);
    for (const [apid] of apids) g.ifaces.packet('phone', Number(apid), 10);
    g.ifaces.packet('phone', 2000, 10);
    const named = g.ifaces.view([]).targets.find((x) => x.target === 'phone')!.apids.map((a) => [a.apid, a.name]);
    expect(named).toEqual([...apids.map(([apid, a]) => [Number(apid), a.name]), [2000, 'APID 2000']]);
  });
});
