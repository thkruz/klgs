import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { startServer } from '../src/app';
import type { RunningServer } from '../src/app';
import { encode, toHex } from '@klgs/mission-klsat/codec';
import { FakeFlight } from './fakeFlight';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let srv: RunningServer;
let dir: string;
const closers: (() => void)[] = [];

async function waitFor<T>(fn: () => T | false | undefined, what: string, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`timeout waiting for ${what}`); await sleep(30); }
}
function consoleClient(role: 'operator' | 'instructor' = 'operator') {
  const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/console?role=${role}`);
  closers.push(() => ws.close());
  const got: any[] = [];
  ws.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.type !== 'state') got.push(m); });
  const opened = new Promise<void>((ok) => ws.once('open', () => ok()));
  const ask = async (m: any) => {
    await opened;
    const reqId = `r${got.length}-${Math.random()}`;
    ws.send(JSON.stringify({ ...m, reqId }));
    return waitFor(() => got.find((x) => x.reqId === reqId), `reply to ${m.type}`);
  };
  return { ws, got, ask, opened };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'klsat-hist-int-'));
  // A finished earlier session on disk, to be opened read-only.
  const old = join(dir, 'sessions', 'm-20250101-01');
  mkdirSync(old, { recursive: true });
  writeFileSync(join(old, 'mission.json'), JSON.stringify({ missionId: 'm-20250101-01', createdUtc: '2025-01-01T00:00:00.000Z' }));
  const T = 1_735_689_600_000;
  const rec = (i: number, light: number) => JSON.stringify({
    t: T + i * 1000, target: 'phone', dir: 'rx',
    hex: toHex(encode({ kind: 'sensors', seq: i, utcMs: T + i * 1000, playback: false, lightLux: light, pressureHpa: 1000, proximityCm: 5, accel: [0, 0, 9.8], gyro: [0, 0, 0], mag: [1, 2, 3], source: 1, sampleAgeMs: 0 })),
  });
  writeFileSync(join(old, 'packets.jsonl'), [rec(0, 10), rec(1, 20), rec(2, 30)].join('\n') + '\n');
  srv = await startServer({ port: 0, devToken: 'dev', sessionsDir: join(dir, 'sessions'), frameStaleMs: 400, broadcastMs: 100, quiet: true });
});
afterAll(async () => {
  for (const c of closers) try { c(); } catch { /* ignore */ }
  await srv.close(); await sleep(200);
  rmSync(dir, { recursive: true, force: true });
});

describe('history over the console WebSocket', () => {
  it('answers a query, pushes live appends to a subscriber, places playback by sample time, lists sessions and exports a CSV', async () => {
    const f = new FakeFlight({ port: srv.port, token: 'dev', target: 'phone' });
    closers.push(() => f.close());
    await f.connect(); f.hello();
    await waitFor(() => f.messages.find((m) => m.type === 'paired'), 'paired');
    const c = consoleClient();
    const sub = await c.ask({ type: 'history_subscribe', target: 'phone', channels: ['SENS_LIGHT', 'ATT_YAW'] });
    expect(sub.type).toBe('history_subscribed');

    const t0 = Date.now();
    f.sensRecorder = []; f.contact = 1;
    for (let i = 0; i < 3; i++) { f.beacon(); f.attitude([0, 0, Math.sin(Math.PI / 4), Math.cos(Math.PI / 4)]); await sleep(20); }
    // loss of signal: two sensors frames recorded with the playback flag, sampled before the live ones
    f.linkMode = 1; f.contact = 0;
    f.sensRecorder.push(f.sens(true, t0 - 60_000, 55), f.sens(true, t0 - 59_000, 56));
    f.acquire();
    await sleep(200);

    const r = await c.ask({ type: 'history_query', target: 'phone', channels: ['SENS_LIGHT', 'SENS_ACC_Z', 'BATT_SOC.eff', 'ATT_YAW', 'LINK_HK_GAP_MS'], from: t0 - 120_000, to: t0 + 60_000, maxPoints: 100 });
    expect(r.type).toBe('history_result');
    expect(r.session).toBe(srv.ground.missionId);
    const light = r.channels.SENS_LIGHT;
    expect(light.unit).toBe('lx');
    expect(light.v).toEqual([55, 56, 100, 100, 100]);
    expect(light.pb).toEqual([1, 1, 0, 0, 0]);
    expect(light.t[0]).toBe(t0 - 60_000);
    expect(r.channels.SENS_ACC_Z.v[0]).toBeCloseTo(9.81, 4);
    expect(r.channels['BATT_SOC.eff'].v.length).toBeGreaterThanOrEqual(3);
    expect(r.channels.ATT_YAW.v[0]).toBeCloseTo(90, 3);
    expect(r.channels.LINK_HK_GAP_MS.v.length).toBeGreaterThanOrEqual(2);

    const appended = await waitFor(() => c.got.filter((m) => m.type === 'history_append'), 'live appends');
    const lightPoints = appended.flatMap((m) => m.points.SENS_LIGHT ?? []);
    expect(lightPoints.length).toBe(5);
    expect(appended.every((m) => m.target === 'phone' && !('SENS_PRESS' in m.points))).toBe(true);

    const bad = await c.ask({ type: 'history_query', target: 'phone', channels: ['NOT_A_CHANNEL'] });
    expect(bad.type).toBe('history_error');

    const sessions = await c.ask({ type: 'sessions_list' });
    expect(sessions.current).toBe(srv.ground.missionId);
    expect(sessions.sessions.map((s: any) => s.missionId)).toContain('m-20250101-01');
    const past = await c.ask({ type: 'history_query', session: 'm-20250101-01', target: 'phone', channels: ['SENS_LIGHT', 'SENS_MAG_Z'] });
    expect(past.channels.SENS_LIGHT.v).toEqual([10, 20, 30]);
    expect(past.channels.SENS_MAG_Z.v).toEqual([3, 3, 3]);
    const listing = await c.ask({ type: 'history_channels', session: 'm-20250101-01' });
    expect(listing.available.phone.map((x: any) => x.id)).toContain('SENS_LIGHT');
    expect(listing.channels.length).toBeGreaterThan(30);

    // operator console has no way to write: the past session files are untouched
    expect(readdirSync(join(dir, 'sessions', 'm-20250101-01')).sort()).toEqual(['mission.json', 'packets.jsonl']);

    const inst = consoleClient('instructor');
    await inst.ask({ type: 'history_unsubscribe' });
    const evDir = srv.ground.exportEvidence();
    const csv = readFileSync(join(evDir, 'history.csv'), 'utf8').split('\n');
    expect(csv[0]).toBe('target,channel,unit,utcMs,utcIso,value,playback,missionUtc');
    expect(csv.filter((l) => l.startsWith('phone,SENS_LIGHT,lx,')).length).toBe(5);
    expect(csv.some((l) => l.startsWith('phone,BATT_SOC.eff,%,'))).toBe(true);
    for (const k of ['sim', 'eff']) expect(csv.some((l) => l.startsWith(`phone,SUN_ILLUM.${k},lx,`))).toBe(true);
    expect(existsSync(join(evDir, 'packets.jsonl'))).toBe(true);
  });
});
