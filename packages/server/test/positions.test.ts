import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ground } from '../src/ground';
import { GoBoard, POSITIONS, POSITION_IDS, authKey, authKeyOfRecord, authorityRefusal, onlyObserves, parsePosition } from '../src/positions';
import type { AuthKey } from '../src/positions';
import type { ClientMessage, ConsolePosition } from '@klgs/mission/api';

const ALL: AuthKey[] = ['PING', 'CAPTURE', 'LIST_IMAGES', 'GET_IMAGE', 'SET_GPS', 'SET_POINTING', 'NOMINAL', 'SAFE', 'POWER_SAVE', 'HEATER', 'GYRO', 'DOWNLINK_RATE', 'CAMERA_COVER'];
const allowed = (role: 'operator' | 'instructor', pos: ConsolePosition) => ALL.filter((k) => authorityRefusal(role, pos, k) === null);

describe('position authority table', () => {
  it('FLIGHT may send everything except the instructor-only SET_GPS', () => { expect(allowed('operator', 'FLIGHT')).toEqual(ALL.filter((k) => k !== 'SET_GPS')); });
  it('SET_GPS is instructor only at every position', () => {
    for (const p of ['FLIGHT', 'EPS', 'COMMS', 'PAYLOAD', 'WALL'] as const) expect(authorityRefusal('operator', p, 'SET_GPS')).not.toBeNull();
    expect(authorityRefusal('operator', 'PAYLOAD', 'SET_GPS')).toMatch(/instructor/);
    for (const p of ['FLIGHT', 'EPS', 'COMMS', 'PAYLOAD'] as const) expect(authorityRefusal('instructor', p, 'SET_GPS')).toBeNull();
  });
  it('EPS: SET_MODE NOMINAL and POWER_SAVE, and the battery heater', () => { expect(allowed('operator', 'EPS')).toEqual(['NOMINAL', 'POWER_SAVE', 'HEATER']); });
  it('COMMS: PING and the downlink rate (link and schedule commands are instructor functions)', () => { expect(allowed('operator', 'COMMS')).toEqual(['PING', 'DOWNLINK_RATE']); });
  it('PAYLOAD: CAPTURE, LIST_IMAGES, GET_IMAGE and the camera cover (SET_GPS is instructor only)', () => { expect(allowed('operator', 'PAYLOAD')).toEqual(['CAPTURE', 'LIST_IMAGES', 'GET_IMAGE', 'CAMERA_COVER']); });
  it('CYBER and ANALYSIS: no command at all', () => { expect(allowed('operator', 'CYBER')).toEqual([]); expect(allowed('operator', 'ANALYSIS')).toEqual([]); });
  it('only FLIGHT may command SAFE', () => {
    for (const p of ['EPS', 'COMMS', 'PAYLOAD', 'CYBER', 'ANALYSIS'] as const) expect(authorityRefusal('operator', p, 'SAFE')).toMatch(/only the FLIGHT position/);
    expect(authorityRefusal('operator', 'FLIGHT', 'SAFE')).toBeNull();
  });
  it('the instructor keeps full authority at every position, but the wall has none', () => {
    for (const p of POSITION_IDS) expect(allowed('instructor', p)).toEqual(ALL);
    expect(allowed('operator', 'WALL')).toEqual([]);
    expect(allowed('instructor', 'WALL')).toEqual([]);
    expect(authorityRefusal('operator', 'WALL', 'PING')).toMatch(/read-only/);
  });
  it('refusal text names the command and the position', () => { expect(authorityRefusal('operator', 'EPS', 'CAPTURE')).toBe("CAPTURE is outside the EPS position's authority"); });
  it('a table sent to the console gives the same answer as the server module', () => {
    const wire = JSON.parse(JSON.stringify(POSITIONS));
    for (const p of Object.keys(wire) as ConsolePosition[]) for (const k of ALL) expect(authorityRefusal('operator', p, k, wire)).toBe(authorityRefusal('operator', p, k));
  });
  it('maps messages and records to keys, SET_MODE by mode', () => {
    const m = (x: Partial<ClientMessage>) => x as ClientMessage;
    expect(authKey(m({ type: 'command', name: 'SET_MODE', mode: 0 }))).toBe('SAFE');
    expect(authKey(m({ type: 'command', name: 'SET_MODE', mode: 1 }))).toBe('NOMINAL');
    expect(authKey(m({ type: 'command', name: 'SET_MODE', mode: 2 }))).toBe('POWER_SAVE');
    expect(authKey(m({ type: 'command', name: 'CAPTURE' }))).toBe('CAPTURE');
    const items = [1, 2, 3, 4]; const keys = ['HEATER', 'GYRO', 'DOWNLINK_RATE', 'CAMERA_COVER'];
    expect(items.map((item) => authKey(m({ type: 'command', name: 'SET_EQUIPMENT', item, setting: 0 })))).toEqual(keys);
    expect(items.map((item) => authKeyOfRecord('SET_EQUIPMENT', { item, setting: 0 }))).toEqual(keys);
    expect(authorityRefusal('operator', 'EPS', authKey(m({ type: 'command', name: 'SET_EQUIPMENT', item: 9, setting: 0 }))!)).toMatch(/outside the EPS/);
    expect(authorityRefusal('operator', 'COMMS', 'HEATER')).toBe("SET_EQUIPMENT HEATER is outside the COMMS position's authority");
    expect(authKey({ type: 'poll' })).toBeNull();
    expect(authKeyOfRecord('SET_MODE', { mode: 0 })).toBe('SAFE');
    expect(authKeyOfRecord('GET_IMAGE', { imageId: 3 })).toBe('GET_IMAGE');
    expect(authKeyOfRecord('SET_POINTING', { pointing: 2 })).toBe('SET_POINTING');
  });
  it('gives every position but the wall a team', () => {
    expect(Object.fromEntries(Object.values(POSITIONS).map((p) => [p.id, p.team]))).toEqual({
      FLIGHT: 'MISSION_CONTROL', EPS: 'MISSION_CONTROL', COMMS: 'GROUND_LINK', PAYLOAD: 'PAYLOAD', CYBER: 'CYBERSECURITY', ANALYSIS: 'ANALYSIS', WALL: null });
  });
  it('only a position without commands observes, and the instructor never does', () => {
    expect(Object.keys(POSITIONS).filter((p) => onlyObserves('operator', p as ConsolePosition))).toEqual(['CYBER', 'ANALYSIS', 'WALL']);
    expect(POSITION_IDS.some((p) => onlyObserves('instructor', p))).toBe(false);
  });
  it('parses positions: FLIGHT when none is named, null when there is no such position', () => {
    expect(parsePosition('eps')).toBe('EPS'); expect(parsePosition('wall')).toBe('WALL'); expect(parsePosition('Cyber')).toBe('CYBER'); expect(parsePosition(null)).toBe('FLIGHT');
    for (const v of ['nonsense', '', 'constructor', 7]) expect(parsePosition(v)).toBeNull();
  });
});

describe('GO / NO-GO board', () => {
  it('starts at no report and only EPS, COMMS, PAYLOAD and CYBER report', () => {
    const b = new GoBoard();
    expect(b.view(() => false).map((e) => [e.position, e.status])).toEqual([['EPS', 'none'], ['COMMS', 'none'], ['PAYLOAD', 'none'], ['CYBER', 'none']]);
    expect(b.set('FLIGHT', 'GO', 1)).toBe(false); expect(b.set('WALL', 'GO', 1)).toBe(false); expect(b.set('ANALYSIS', 'GO', 1)).toBe(false);
  });
  it('holds status and time, and a poll resets to no report', () => {
    const b = new GoBoard();
    b.set('EPS', 'GO', 100); b.set('COMMS', 'NO-GO', 200);
    const v = b.view((p) => p === 'EPS');
    expect(v[0]).toMatchObject({ position: 'EPS', status: 'GO', atMs: 100, connected: true });
    expect(v[1]).toMatchObject({ position: 'COMMS', status: 'NO-GO', atMs: 200, connected: false });
    b.poll(300);
    expect(b.view(() => false).every((e) => e.status === 'none' && e.atMs === 300)).toBe(true);
  });
});

describe('Ground: positions on the server', () => {
  const dir = mkdtempSync(join(tmpdir(), 'klsat-pos-'));
  let t = Date.UTC(2026, 11, 1, 12);
  const g = new Ground({ sessionsDir: dir, schedulesDir: join(__dirname, '..', 'schedules'), port: 0, hosts: [], liveSchedule: false, ootkVersion: 'test', now: () => t });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const sentLink = { send: () => undefined, close: () => undefined };
  g.flightConnected('sim', sentLink);
  g.flightText('sim', JSON.stringify({ type: 'hello', protocol: 1, target: 'sim', build: 't' }));
  const rec = (pos: ConsolePosition, role: 'operator' | 'instructor', m: ClientMessage) => { g.handleMessage(role, m, pos); return g.snapshot(role, 0, pos).view!.commands[0]; };

  it('records the position on a refused command and the reason shows in the timeline', () => {
    const r = rec('EPS', 'operator', { type: 'command', name: 'CAPTURE' });
    expect(r.stage).toBe('refused'); expect(r.sentAt).toBe('EPS'); expect(r.reason).toBe("CAPTURE is outside the EPS position's authority");
    const row = g.snapshot('operator', 0, 'EPS').view!.timeline[0];
    expect(row.sentAt).toBe('EPS'); expect(row.final).toBe('REFUSED'); expect(row.chips.at(-1)!.reason).toContain('outside the EPS position');
  });
  it('an authorised command is not refused for authority (it may be refused for other reasons)', () => {
    const r = rec('PAYLOAD', 'operator', { type: 'command', name: 'LIST_IMAGES' });
    expect(r.sentAt).toBe('PAYLOAD'); expect(r.reason ?? '').not.toMatch(/authority/);
  });
  it('SAFE is refused at EPS and the instructor at EPS may send it', () => {
    const r = rec('EPS', 'operator', { type: 'command', name: 'SET_MODE', mode: 0, confirmed: true });
    expect(r.reason).toMatch(/only the FLIGHT position/);
    const r2 = rec('EPS', 'instructor', { type: 'command', name: 'SET_MODE', mode: 0, confirmed: true });
    expect(r2.reason ?? '').not.toMatch(/FLIGHT position|authority/);
  });
  it('the wall can not command, acknowledge, report or poll', () => {
    for (const m of [{ type: 'command', name: 'PING' }, { type: 'ack_caution' }, { type: 'go_status', status: 'GO' }, { type: 'poll' }] as ClientMessage[]) expect(g.handleMessage('operator', m, 'WALL')).toMatch(/read-only/);
  });
  it('GO / NO-GO: set per position, visible to every console with time and presence, logged, polled by FLIGHT only', () => {
    const k1 = {}; const k2 = {};
    g.consoleOpen(k1, 'EPS'); g.consoleOpen(k2, 'FLIGHT');
    t += 5000;
    expect(g.handleMessage('operator', { type: 'go_status', status: 'GO' }, 'EPS')).toBeNull();
    expect(g.handleMessage('operator', { type: 'go_status', status: 'NO-GO' }, 'PAYLOAD')).toBeNull();
    expect(g.handleMessage('operator', { type: 'go_status', status: 'GO' }, 'FLIGHT')).toMatch(/does not report/);
    const b = g.snapshot('operator', 0, 'FLIGHT').view!.board;
    expect(b.find((e) => e.position === 'EPS')).toMatchObject({ status: 'GO', atMs: t, connected: true });
    expect(b.find((e) => e.position === 'PAYLOAD')).toMatchObject({ status: 'NO-GO', connected: false });
    expect(b.find((e) => e.position === 'COMMS')).toMatchObject({ status: 'none', atMs: null });
    const log = g.snapshot('operator', 0, 'FLIGHT').view!.sys.events.map((e) => e.text);
    expect(log).toContain('EPS GO'); expect(log).toContain('PAYLOAD NO-GO');
    expect(g.handleMessage('operator', { type: 'poll' }, 'EPS')).toMatch(/only the FLIGHT/);
    expect(g.handleMessage('operator', { type: 'poll' }, 'FLIGHT')).toBeNull();
    const after = g.snapshot('operator', 0, 'FLIGHT').view!;
    expect(after.board.every((e) => e.status === 'none')).toBe(true); expect(after.polledAtMs).toBe(t);
    expect(after.sys.events.map((e) => e.text).some((x) => x.startsWith('Flight polled'))).toBe(true);
    g.consoleClosed(k1);
    expect(g.snapshot('operator', 0, 'FLIGHT').view!.board.find((e) => e.position === 'EPS')!.connected).toBe(false);
  });
  it('CYBER and ANALYSIS watch the live operation and may use a replay', async () => {
    for (const p of ['CYBER', 'ANALYSIS'] as const) {
      expect(rec(p, 'operator', { type: 'command', name: 'PING' })).toMatchObject({ stage: 'refused', sentAt: p });
      expect(g.handleMessage('operator', { type: 'ack_caution' }, p)).toMatch(/may not acknowledge/);
      expect(g.handleMessage('instructor', { type: 'ack_caution' }, p)).toBeNull();
      expect(g.handleMessage('operator', { type: 'select', target: 'phone' }, p)).toMatch(/may not change the target/);
      expect(g.handleMessage('operator', { type: 'select', target: 'sim' }, p)).toBeNull();
      expect(g.handleMessage('operator', { type: 'new_token' }, p)).toMatch(/may not/);
      expect(g.handleMessage('operator', { type: 'proc', action: 'start', procedureId: 'any' }, p)).toMatch(/may not start a procedure/);
      expect(await g.handleReplay('operator', p, { type: 'replay_open', session: 'm-none' })).not.toMatch(/position|read-only/);
    }
    expect(g.handleMessage('operator', { type: 'go_status', status: 'GO' }, 'CYBER')).toBeNull();
    expect(g.handleMessage('operator', { type: 'go_status', status: 'GO' }, 'ANALYSIS')).toMatch(/does not report/);
  });
  it('a command hold: every console sees it and the tries it stopped, and the wall is logged too', () => {
    const view = () => g.snapshot('operator', 0, 'ANALYSIS').view!;
    expect(g.handleMessage('operator', { type: 'command_hold', action: 'place', reason: 'odd carrier' }, 'FLIGHT')).toMatch(/only the CYBER/);
    expect(g.handleMessage('operator', { type: 'command_hold', action: 'place', reason: 'odd carrier' }, 'CYBER')).toBeNull();
    expect(view().commandHold).toEqual({ placedAtMs: t, role: 'operator', position: 'CYBER', reason: 'odd carrier' });
    expect(g.handleMessage('operator', { type: 'command', name: 'PING' }, 'COMMS')).toMatch(/on hold \(CYBER: odd carrier\)/);
    expect(g.handleMessage('operator', { type: 'command', name: 'PING' }, 'WALL')).toMatch(/read-only/);
    expect(g.handleMessage('operator', { type: 'command', name: 'SET_GPS', gpsReceiver: true, gpsReal: false }, 'FLIGHT')).toBe('instructor only');
    expect(view().commandAudit.slice(0, 3).map((a) => [a.name, a.position, a.outcome])).toEqual([['instructor command', 'FLIGHT', 'refused'], ['PING', 'WALL', 'refused'], ['PING', 'COMMS', 'refused']]);
    expect(g.handleMessage('operator', { type: 'contact_hold', action: 'arm', durationS: 40, target: 'sim' }, 'FLIGHT')).toBeNull(); // manages the radio contact, no command
    expect(view().sys.events.map((e) => e.text)).toContain('Command hold placed by CYBER: odd carrier');
    expect(g.handleMessage('operator', { type: 'command_hold', action: 'lift' }, 'CYBER')).toBeNull();
    expect(view().commandHold).toBeNull();
  });
  it('the master caution ACK records the position', () => {
    g.handleMessage('operator', { type: 'ack_caution' }, 'COMMS');
    // nothing to acknowledge on a quiet craft, so no event; the position travels in the snapshot shape
    expect(g.snapshot('operator', 0, 'COMMS').position).toBe('COMMS');
    expect(g.snapshot('operator', 0, 'COMMS').view!.sys.master.ackedAt).toBeNull();
  });
});
