import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { startServer } from '../src/app';
import type { RunningServer } from '../src/app';
import type { ClientMessage, Snapshot } from '@klgs/mission/api';
import { encode, toHex } from '@klgs/mission-klsat/codec';
import { crc32 } from '@klgs/mission/crc32';
import { ImageCache } from '@klgs/payload/imageCache';
import { AttitudeResolver } from '../src/attitudeResolver';
import { HistoryStore } from '../src/history';
import { FakeFlight } from './fakeFlight';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const T = 1_735_689_600_000; // session A's clock
const attRec = (t: number, q: [number, number, number, number], target = 'phone') => JSON.stringify({
  t, target, dir: 'rx', hex: toHex(encode({ kind: 'attitude', seq: 1, utcMs: t, playback: false, q, source: 1, quality: 0, sampleAgeMs: 0 })),
});
const qz = (deg: number): [number, number, number, number] => [0, 0, Math.sin((deg * Math.PI) / 360), Math.cos((deg * Math.PI) / 360)];
const jpg = (n: number) => Uint8Array.from({ length: 600 }, (_, i) => (i * 5 + n) & 255);

function session(root: string, id: string, createdUtc: string, lines: string[] | null) {
  const d = join(root, id); mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'mission.json'), JSON.stringify({ missionId: id, createdUtc }));
  writeFileSync(join(d, 'events.jsonl'), '');
  if (lines) writeFileSync(join(d, 'packets.jsonl'), lines.join('\n') + '\n');
}
async function waitFor<T>(fn: () => Promise<T | false | undefined> | T | false | undefined, what: string, ms = 6000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timeout waiting for ${what}`); await sleep(40); }
}

describe('ImageCache attitude field', () => {
  it('loads an index file written before the field existed, stores a result and keeps it across instances', () => {
    const root = mkdtempSync(join(tmpdir(), 'klsat-attc-'));
    try {
      const a = jpg(1); const c1 = new ImageCache(root, 'sim'); c1.put(1, a, crc32(a), T, 1);
      expect(JSON.parse(readFileSync(join(root, 'sim', 'index.json'), 'utf8')).images[0].attitude).toBeUndefined();
      const c2 = new ImageCache(root, 'sim');
      expect(c2.catalog()[0].attitude).toBeNull();
      expect(c2.needingAttitude().length).toBe(1);
      c2.setAttitude(1, crc32(a), { found: true, q: [0, 0, 0, 1], sampleUtcMs: T, offsetMs: 0, session: 'm-1' });
      const c3 = new ImageCache(root, 'sim');
      expect(c3.catalog()[0].attitude).toMatchObject({ found: true, session: 'm-1' });
      expect(c3.needingAttitude().length).toBe(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('AttitudeResolver', () => {
  it('takes the nearest sample within 10 s from an earlier session, says why when none, and reads only covering sessions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'klsat-attr-'));
    try {
      session(root, 'm-20250101-01', new Date(T).toISOString(), [attRec(T, qz(10)), attRec(T + 1000, qz(20)), attRec(T + 2000, qz(30))]);
      session(root, 'm-20250102-01', new Date(T + 86_400_000).toISOString(), [attRec(T + 86_400_000, qz(40))]);
      session(root, 'm-20250103-01', new Date(T + 2 * 86_400_000).toISOString(), null); // log missing
      const r = new AttitudeResolver(root, 'm-20250105-01', new HistoryStore(), join(root, '_c', 'ranges.json'));
      const hit = await r.resolve('phone', T + 1300, 5);
      expect(hit).toMatchObject({ found: true, session: 'm-20250101-01', sampleUtcMs: T + 1000, offsetMs: -300 });
      expect(await r.resolve('phone', T + 60_000, 5)).toMatchObject({ found: false, reason: 'no-telemetry' });
      expect(await r.resolve('sim', T + 1000, 5)).toMatchObject({ found: false, reason: 'no-telemetry' });
      expect(await r.resolve('phone', T + 2 * 86_400_000 + 500, 5)).toMatchObject({ found: false, reason: 'session-log-missing' });
      expect(await r.resolve('phone', null, 5)).toMatchObject({ found: false, reason: 'no-capture-time' });
      expect(existsSync(join(root, '_c', 'ranges.json'))).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('attitude at capture through the ground', () => {
  let srv: RunningServer; let dir: string; let sessions: string; let f: FakeFlight;
  const sockets: WebSocket[] = [];
  const state = async (): Promise<Snapshot> => (await (await fetch(`http://127.0.0.1:${srv.port}/api/state?role=operator`)).json()) as Snapshot;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'klsat-attg-')); sessions = join(dir, 'sessions');
    // session A recorded attitude; the image was captured then and cached by a server run that did not know the attitude
    session(sessions, 'm-20250101-01', new Date(T).toISOString(), [attRec(T, qz(10)), attRec(T + 1000, qz(20)), attRec(T + 2000, qz(30))]);
    const old = new ImageCache(join(sessions, '_image-cache'), 'phone'); const a = jpg(7); old.put(3, a, crc32(a), T + 1100, 1);
    srv = await startServer({ port: 0, devToken: 'dev', sessionsDir: sessions, frameStaleMs: 60_000, autoListMinMs: 300, broadcastMs: 100, quiet: true });
    f = new FakeFlight({ port: srv.port, token: 'dev', target: 'phone' });
    await f.connect(); f.hello();
    await waitFor(() => f.messages.find((m) => m.type === 'paired'), 'paired');
    for (let i = 0; i < 3; i++) { f.beacon(); await sleep(40); }
  });
  afterAll(async () => {
    try { f.close(); } catch { /* ignore */ }
    for (const w of sockets) try { w.close(); } catch { /* ignore */ }
    await srv.close(); await sleep(200); rmSync(dir, { recursive: true, force: true });
  });
  const entries = async () => (await state()).view?.imageCatalog ?? [];
  const send = (m: ClientMessage) => { const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/console?role=operator`); sockets.push(ws); ws.on('open', () => ws.send(JSON.stringify(m))); };
  const indexOf = () => JSON.parse(readFileSync(join(sessions, '_image-cache', 'phone', 'index.json'), 'utf8')).images as any[];

  it('gives an image captured in session A and cached earlier the attitude from A, without a new retrieval', async () => {
    const e = await waitFor(async () => (await entries()).find((x) => x.imageId === 3 && x.attitude), 'attitude of image 3');
    expect(e.attitude).toMatchObject({ found: true, session: 'm-20250101-01', sampleUtcMs: T + 1000, offsetMs: -100 });
    expect(indexOf().find((i) => i.imageId === 3).attitude.found).toBe(true);
  });

  it('stores the attitude when an image is retrieved live, found by the current session', async () => {
    const now = Date.now();
    f.attitude(qz(50), now - 500); await sleep(30);
    const id = f.captureNow(now);
    send({ type: 'command', name: 'LIST_IMAGES' });
    await waitFor(async () => (await entries()).find((x) => x.imageId === id), 'listed');
    send({ type: 'command', name: 'GET_IMAGE', imageId: id });
    const e = await waitFor(async () => (await entries()).find((x) => x.imageId === id && x.attitude), 'attitude after retrieval');
    expect(e.attitude).toMatchObject({ found: true });
    expect((e.attitude as any).session).toMatch(/^m-/);
    expect(Math.abs((e.attitude as any).offsetMs)).toBeLessThanOrEqual(10_000);
  });

  it('stores none-found once for a capture made out of contact, then fills it in when playback arrives', async () => {
    const t0 = Date.now() - 120_000;
    const id = f.captureNow(t0);
    send({ type: 'command', name: 'LIST_IMAGES' });
    await waitFor(async () => (await entries()).find((x) => x.imageId === id), 'listed');
    send({ type: 'command', name: 'GET_IMAGE', imageId: id });
    const none = await waitFor(async () => (await entries()).find((x) => x.imageId === id && x.attitude), 'none stored');
    expect(none.attitude).toMatchObject({ found: false, reason: 'no-telemetry' });
    const stamp = (indexOf().find((i) => i.imageId === id).attitude as any).searchedAtMs;
    for (let i = 0; i < 4; i++) { f.beacon(); await sleep(60); await state(); }
    expect((indexOf().find((i) => i.imageId === id).attitude as any).searchedAtMs).toBe(stamp); // not searched again
    f.attitude(qz(70), t0 + 2000, true);
    const got = await waitFor(async () => (await entries()).find((x) => x.imageId === id && x.attitude?.found), 'attitude after playback', 8000);
    expect(got.attitude).toMatchObject({ found: true, offsetMs: 2000 });
  });
});
