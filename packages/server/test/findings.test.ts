import { afterAll, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ClientMessage, ConsolePosition } from '@klgs/mission/api';
import { Ground } from '../src/ground';

const hello = JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/protocol/hello-fixtures.json'), 'utf8')).find((f: { name: string }) => f.name === 'hello-sim-klsat-2').text;
const dir = mkdtempSync(join(tmpdir(), 'klgs-findings-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const open = (t: number) => {
  const g = new Ground({ sessionsDir: dir, schedulesDir: join(__dirname, '..', 'schedules'), port: 0, hosts: [], liveSchedule: true, ootkVersion: 'test', now: () => t });
  return { g, say: (m: ClientMessage, p: ConsolePosition = 'ANALYSIS') => g.handleMessage('operator', m, p), seen: (p: ConsolePosition) => g.snapshot('operator', 0, p).findings };
};

it('shows a finding to every console, writes it to the session log and keeps it over a restart', () => {
  const t = Date.UTC(2026, 11, 22, 6), a = open(t);
  a.g.flightConnected('sim', { send: () => undefined, close: () => undefined }); a.g.flightText('sim', hello); a.g.handleMessage('instructor', { type: 'schedule_send' });
  expect(a.seen('EPS')).toEqual([]);
  expect(a.say({ type: 'finding', action: 'add', title: 'Battery drain', text: 'More than planned.' })).toBeNull();
  expect(a.say({ type: 'finding', action: 'add', title: 'x', text: 'y' }, 'EPS')).toMatch(/only ANALYSIS/u);
  expect(a.say({ type: 'finding', action: 'acknowledge', id: 1 }, 'FLIGHT')).toBeNull();
  for (const p of ['FLIGHT', 'EPS', 'COMMS', 'WALL'] as const) expect(a.seen(p)).toMatchObject([{ id: 1, title: 'Battery drain', acknowledged: { position: 'FLIGHT' } }]);
  const lines = readFileSync(join(dir, a.g.missionId, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  expect(lines.filter((e) => e.kind === 'finding').map((e) => e.detail.action)).toEqual(['add', 'acknowledge']);
  expect(a.g.snapshot('operator', 0, 'CYBER').security!.filter((e) => e.kind === 'authority_refused')).toHaveLength(1);
  const b = open(t + 5000);
  expect(b.g.resumed).toBe(true); expect(b.seen('FLIGHT')).toEqual(a.seen('FLIGHT'));
});
