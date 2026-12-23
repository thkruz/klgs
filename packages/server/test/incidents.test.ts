import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ClientMessage, ConsolePosition, Role } from '@klgs/mission/api';
import { Ground } from '../src/ground';
import { readRunFile } from '../src/runFile';

const hello = JSON.parse(JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/protocol/hello-fixtures.json'), 'utf8')).find((f: any) => f.name === 'hello-sim-klsat-2').text);
delete hello.craft.radio; // no modeled radio link
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function rig(earlier?: { dir: string; t: number }) {
  const dir = earlier?.dir ?? mkdtempSync(join(tmpdir(), 'klgs-incidents-')); if (!earlier) dirs.push(dir);
  const t = earlier?.t ?? Date.UTC(2026, 11, 22, 6);
  const g = new Ground({ sessionsDir: dir, schedulesDir: join(__dirname, '..', 'schedules'), port: 0, hosts: [], liveSchedule: true, ootkVersion: 'test', now: () => t });
  g.security({ kind: 'link_refused', level: 'caution', target: null, source: '192.0.2.7', text: 'wrong token' });
  const say = (m: ClientMessage, position: ConsolePosition = 'CYBER', role: Role = 'operator') => g.handleMessage(role, m, position);
  const snap = (position: ConsolePosition, role: Role = 'operator') => g.snapshot(role, 0, position);
  const log = () => readFileSync(join(dir, g.missionId, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { g, dir, t, say, snap, log, eventId: () => snap('CYBER').security![0].id };
}

describe('security incidents in a ground session', () => {
  it('shows them to the consoles that get the security log, and to no other', () => {
    const r = rig();
    expect(r.say({ type: 'incident', action: 'open', title: 'Refused link', eventIds: [r.eventId()] })).toBeNull();
    for (const p of ['CYBER', 'FLIGHT'] as const) expect(r.snap(p).incidents).toMatchObject([{ id: 1, title: 'Refused link', events: [{ source: '192.0.2.7' }] }]);
    expect(r.snap('EPS', 'instructor').incidents).toHaveLength(1);
    for (const p of ['EPS', 'COMMS', 'PAYLOAD', 'ANALYSIS', 'WALL'] as const) {
      const s = r.snap(p);
      expect(s.incidents).toBeUndefined();
      expect(JSON.stringify(s)).not.toContain('Refused link');
    }
  });
  it('logs a refused try as a security event, from the wall display too', () => {
    const r = rig();
    expect(r.say({ type: 'incident', action: 'open', title: 'x' }, 'EPS')).toMatch(/only CYBER/u);
    expect(r.say({ type: 'incident', action: 'open', title: 'x' }, 'WALL')).toBe('the wall display is read-only');
    expect(r.snap('CYBER').security!.filter((e) => e.kind === 'authority_refused').map((e) => e.source).sort()).toEqual(['operator at EPS', 'operator at WALL']);
    expect(r.snap('CYBER').incidents).toEqual([]);
    expect(r.log().some((e) => e.kind === 'command_refused' || e.kind === 'incident')).toBe(false);
  });
  it('writes each change to the session log and keeps the incidents in the run file', () => {
    const r = rig();
    r.say({ type: 'incident', action: 'open', title: 'Refused link' });
    r.say({ type: 'incident', action: 'link', id: 1, eventIds: [r.eventId()] });
    r.say({ type: 'incident', action: 'note', id: 1, text: 'checking' }, 'FLIGHT');
    r.say({ type: 'incident', action: 'close', id: 1, finding: 'an old token' });
    expect(r.log().filter((e) => e.kind === 'incident').map((e) => e.detail.action)).toEqual(['open', 'link', 'note', 'close']);
    expect(readRunFile(r.dir)!.incidents).toMatchObject({ nextId: 2, incidents: [{ id: 1, closed: { finding: 'an old token' } }] });
  });
  it('a restarted server keeps them', () => {
    const a = rig();
    // a run is resumed while an uploaded schedule is still open
    a.g.flightConnected('sim', { send: () => undefined, close: () => undefined }); a.g.flightText('sim', JSON.stringify(hello));
    a.g.handleMessage('instructor', { type: 'schedule_send' });
    a.say({ type: 'incident', action: 'open', title: 'Refused link', eventIds: [a.eventId()] });
    const b = rig({ dir: a.dir, t: a.t + 5000 });
    expect(b.g.resumed).toBe(true);
    expect(b.snap('CYBER').incidents).toEqual(a.snap('CYBER').incidents);
    expect(b.say({ type: 'incident', action: 'open', title: 'second' })).toBeNull();
    expect(b.snap('CYBER').incidents!.map((i) => i.id)).toEqual([2, 1]);
  });
});
