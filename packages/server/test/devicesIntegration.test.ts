import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../src/app';
import type { RunningServer } from '../src/app';
import type { Snapshot } from '@klgs/mission/api';
import { FakeFlight } from './fakeFlight';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let srv: RunningServer; let dir: string;
const flights: FakeFlight[] = [];
const state = async (): Promise<Snapshot> => (await (await fetch(`http://127.0.0.1:${srv.port}/api/state?role=operator`)).json()) as Snapshot;
async function until<T>(fn: () => Promise<T | false>, what: string): Promise<T> {
  const end = Date.now() + 5000;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timeout waiting for ${what}`); await sleep(40); }
}
async function pair(device?: { manufacturer: string; model: string }) {
  const f = new FakeFlight({ port: srv.port, token: 'dev', target: 'phone' });
  flights.push(f); await f.connect(); f.hello(2, device);
  await until(async () => f.messages.find((m) => m.type === 'paired') ?? false, 'paired');
  return f;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'klsat-device-test-'));
  srv = await startServer({ port: 0, devToken: 'dev', sessionsDir: join(dir, 'sessions'), frameStaleMs: 400, autoListMinMs: 300, broadcastMs: 100, quiet: true });
});
afterAll(async () => { for (const f of flights) try { f.close(); } catch { /* ignore */ } await srv.close(); await sleep(300); rmSync(dir, { recursive: true, force: true }); });

describe('device profile on the ground', () => {
  it('uses generic limits for a hello without a device, then the Nexus 5 limits when the model is reported', async () => {
    const old = await pair();
    let v = (await until(async () => { const s = await state(); return s.view?.target === 'phone' ? s : false; }, 'phone view')).view!;
    expect(v.device).toMatchObject({ id: 'generic', exact: false, reported: null });
    expect(v.sys.rows.BATT_V.lim?.yellowHigh).toBe(4.2);
    expect(v.sys.rows.BATT_V.limFrom).toBe('craft');
    old.close();
    const f = await pair({ manufacturer: 'LGE', model: 'Nexus 5' });
    v = (await until(async () => { const s = await state(); return s.view?.device.id === 'lg-nexus-5' ? s : false; }, 'nexus profile')).view!;
    expect(v.device).toMatchObject({ exact: true, displayName: 'LG Nexus 5', reported: { manufacturer: 'LGE', model: 'Nexus 5' } });
    expect(v.sys.rows.BATT_V.lim?.yellowHigh).toBe(4.35);
    expect(v.sys.rows.BATT_V.limFrom).toBe('device');
    expect(v.sys.rows.EPS_LOAD.limFrom).toBe('craft');
    f.close();
    await pair({ manufacturer: 'Google', model: 'Pixel 9' });
    v = (await until(async () => { const s = await state(); return s.view?.device.reported?.model === 'Pixel 9' ? s : false; }, 'unknown model')).view!;
    expect(v.device).toMatchObject({ id: 'generic', exact: false });
    expect(v.sys.rows.BATT_V.lim?.yellowHigh).toBe(4.2);
  });
});
