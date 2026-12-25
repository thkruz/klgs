import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { Replay } from '../src/replay';
import type { ReplayHost } from '../src/replay';
import { decode } from '@klgs/mission-klsat/codec';
import { startServer } from '../src/app';
import type { RunningServer } from '../src/app';

const FIXTURE = fileURLToPath(new URL('./fixtures/recorded/', import.meta.url));
const ID = 'm-20260101-01';
const T0 = Date.UTC(2026, 0, 1);
let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'klsat-replay-')); cpSync(FIXTURE, dir, { recursive: true }); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function host() {
  const h = {
    resets: 0, hello: null as unknown, active: false, fed: [] as number[], // utcMs of every fed housekeeping packet
    replayReset(hello: unknown) { h.resets++; h.hello = hello; h.fed = []; },
    replayFeed(chunks: Uint8Array[]) { for (const c of chunks) { const p = decode(c); if (p.kind === 'housekeeping') h.fed.push(p.utcMs); } },
    replayActive(a: boolean) { h.active = a; },
  };
  return h as typeof h & ReplayHost;
}

describe('replay timing', () => {
  it('opens at the first packet and feeds only up to the position', async () => {
    const h = host(); let now = 1_000_000;
    const r = new Replay(h, dir, 'm-live', () => now);
    expect(await r.openSession(ID)).toBeNull();
    const s = r.current()!;
    expect(s).toMatchObject({ session: ID, source: 'phone', packets: 146, playing: false, recordedDevice: true });
    expect(s.startMs).toBe(T0 + 0); expect(s.endMs).toBe(T0 + 120_100); // last packet is the housekeeping at 120 s (GPS at 120 s is logged 100 ms later)
    expect(h.active).toBe(true);
    expect((h.hello as any).device.model).toBe('Nexus 5');
    expect(h.fed).toEqual([T0]);
  });

  it('plays at 1x with the original spacing, and at 4x, 16x and 60x faster', async () => {
    for (const [speed, expectSeconds] of [[1, 10], [4, 40], [16, 160 > 120 ? 120 : 160], [60, 120]] as const) {
      const h = host(); let now = 0;
      const r = new Replay(h, dir, 'm-live', () => now, 10_000);
      await r.openSession(ID);
      expect(r.setSpeed(speed)).toBeNull();
      r.play();
      now += 10_000; r.tick();      // ten real seconds
      expect(h.fed.length - 1).toBe(Math.min(120, expectSeconds));
      expect(r.current()!.positionMs).toBe(expectSeconds >= 120 ? T0 + 120_100 : T0 + expectSeconds * 1000);
    }
  });

  it('does not run while paused and resumes from the same place', async () => {
    const h = host(); let now = 0;
    const r = new Replay(h, dir, 'm-live', () => now, 10_000);
    await r.openSession(ID); r.play();
    now += 5000; r.tick(); r.pause();
    const at = r.current()!.positionMs;
    now += 30_000; r.tick();
    expect(r.current()!.positionMs).toBe(at);
    r.play(); now += 2000; r.tick();
    expect(r.current()!.positionMs).toBe(at + 2000);
  });

  it('rejects other speeds, stops at the end and plays again from the start', async () => {
    const h = host(); let now = 0;
    const r = new Replay(h, dir, 'm-live', () => now, 10_000);
    await r.openSession(ID);
    expect(r.setSpeed(2)).toMatch(/speed must be/);
    r.setSpeed(60); r.play(); now += 10_000; r.tick();
    expect(r.current()).toMatchObject({ finished: true, playing: false, positionMs: T0 + 120_100 });
    r.play();
    expect(r.current()!.positionMs).toBe(T0);
  });

  it('scrubs forward without delay and backward by starting over', async () => {
    const h = host(); const now = 0;
    const r = new Replay(h, dir, 'm-live', () => now);
    await r.openSession(ID);
    const resets = h.resets;
    r.seek(T0 + 50_000);
    expect(h.fed.at(-1)).toBe(T0 + 50_000); expect(h.fed).toHaveLength(51); expect(h.resets).toBe(resets);
    r.seek(T0 + 20_000);
    expect(h.resets).toBe(resets + 1);
    expect(h.fed.at(-1)).toBe(T0 + 20_000); expect(h.fed).toHaveLength(21);
    r.seek(T0 - 99999);
    expect(r.current()!.positionMs).toBe(T0);
    r.seek(T0 + 9e9);
    expect(r.current()!.positionMs).toBe(T0 + 120_100);
  });

  it('marks contact windows and events, and jumps to the next event', async () => {
    const h = host(); const r = new Replay(h, dir, 'm-live', () => 0);
    await r.openSession(ID);
    const s = r.current()!;
    expect(s.contacts).toEqual([{ startMs: T0 + 20_000, endMs: T0 + 60_000 }]);
    expect(s.markers.map((m) => [m.t - T0, m.kind])).toEqual([[20000, 'mode'], [30000, 'command'], [60000, 'mode'], [90000, 'limit']]);
    expect(r.next()).toBe(true); expect(r.current()!.positionMs).toBe(T0 + 20_000);
    r.next(); expect(r.current()!.positionMs).toBe(T0 + 30_000);
    r.next(); r.next(); expect(r.current()!.positionMs).toBe(T0 + 90_000);
    expect(r.next()).toBe(false);
  });

  it('refuses unknown sessions and closes cleanly', async () => {
    const h = host(); const r = new Replay(h, dir, 'm-live', () => 0);
    expect(await r.openSession('m-19990101-01')).toMatch(/unknown session/);
    expect(await r.openSession('../x')).toMatch(/unknown session/);
    await r.openSession(ID); r.close();
    expect(r.current()).toBeNull(); expect(h.active).toBe(false);
  });

  it('never writes into the replayed session', async () => {
    const before = readdirSync(join(dir, ID)).map((f) => [f, statSync(join(dir, ID, f)).size]);
    const h = host(); const r = new Replay(h, dir, 'm-live', () => 0);
    await r.openSession(ID); r.seek(T0 + 100_000); r.seek(T0 + 5000); r.close();
    expect(readdirSync(join(dir, ID)).map((f) => [f, statSync(join(dir, ID, f)).size])).toEqual(before);
  });
});

describe('replay through the ground station', () => {
  let srv: RunningServer; let sdir: string;
  beforeAll(async () => {
    sdir = mkdtempSync(join(tmpdir(), 'klsat-replay-srv-'));
    cpSync(FIXTURE, sdir, { recursive: true });
    srv = await startServer({ port: 0, sessionsDir: sdir, schedulesDir: fileURLToPath(new URL('../schedules/', import.meta.url)), liveSchedule: false, quiet: true, broadcastMs: 50, hosts: ['localhost'] });
  });
  afterAll(async () => { await srv.close(); rmSync(sdir, { recursive: true, force: true }); });

  function consoleWs(role: 'operator' | 'instructor', pos = 'FLIGHT') {
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/console?role=${role}&pos=${pos}`);
    let snap: any = null; const notices: string[] = [];
    ws.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.type === 'state') snap = m; else if (m.type === 'notice') notices.push(m.text); });
    const wait = async (fn: () => boolean, what: string) => { const end = Date.now() + 5000; while (!fn()) { if (Date.now() > end) throw new Error(`timeout: ${what}`); await new Promise((r) => setTimeout(r, 25)); } };
    return { ws, get snap() { return snap; }, notices, wait, send: (m: object) => ws.send(JSON.stringify(m)), opened: new Promise<void>((ok) => ws.once('open', () => ok())) };
  }

  it('shows the recording as the REPLAY target, refuses commands to it and leaves the live logs alone', async () => {
    const c = consoleWs('instructor'); await c.opened;
    await c.wait(() => !!c.snap, 'first snapshot');
    const liveDir = srv.ground.missionDir;
    const eventsBefore = readFileSync(join(liveDir, 'events.jsonl'), 'utf8').split('\n').length;
    c.send({ type: 'replay_open', session: ID });
    await c.wait(() => c.snap?.replay?.session === ID && c.snap.view?.target === 'replay', 'replay selected');
    expect(c.snap.view.sourceLabel).toBe('REPLAY');
    expect(c.snap.replay.recordedDevice).toBe(true);
    c.send({ type: 'replay_seek', ms: T0 + 40_000 });
    await c.wait(() => c.snap.replay.positionMs === T0 + 40_000, 'seek');
    await c.wait(() => c.snap.view.channels.find((x: any) => x.id === 'BATT_SOC')?.value !== null, 'values');
    // The page finds which craft was recorded, and a recording is no connection.
    expect(c.snap.targets.replay).toMatchObject({ connected: false, build: expect.any(String) });
    expect(c.snap.view.channels.find((x: any) => x.id === 'BATT_SOC').value).toBeCloseTo(78, 1);
    // a command to the replay target is refused with a reason
    c.send({ type: 'command', name: 'PING' });
    await c.wait(() => c.snap.view.commands.some((x: any) => x.name === 'PING' && x.stage === 'refused'), 'refused command');
    expect(c.snap.view.commands[0].reason).toMatch(/replay: commands are disabled/);
    // neither the live session logs nor the replayed session were written
    const liveLog = readFileSync(join(liveDir, 'events.jsonl'), 'utf8');
    expect(liveLog.split('\n').length).toBe(eventsBefore);
    expect(liveLog).not.toContain('"target":"replay"');
    expect(existsSync(join(liveDir, "packets.jsonl"))).toBe(false);
    expect(statSync(join(sdir, ID, 'packets.jsonl')).size).toBeGreaterThan(1000);
    expect(readdirSync(join(sdir, ID)).sort()).toEqual(['events.jsonl', 'mission.json', 'packets.jsonl']);
    c.send({ type: 'replay_close' });
    await c.wait(() => c.snap.replay === null, 'closed');
    c.ws.close();
  });

  it('shows the replay only on the console that opened it; other consoles and the wall keep the live target', async () => {
    const a = consoleWs('instructor'); const b = consoleWs('operator', 'EPS'); const w = consoleWs('operator', 'WALL');
    await Promise.all([a.opened, b.opened, w.opened]);
    await a.wait(() => !!a.snap && !!b.snap && !!w.snap, 'snapshots');
    const liveBefore = a.snap.selected; // null or a live target: whatever it is, it must not change
    a.send({ type: 'replay_open', session: ID });
    await a.wait(() => a.snap.view?.target === 'replay' && a.snap.replayViewing === true, 'a views replay');
    await b.wait(() => b.snap.replay?.session === ID, 'b sees the replay is open');
    expect(b.snap.selected).toBe(liveBefore); expect(b.snap.replayViewing).toBe(false);
    expect(w.snap.selected).toBe(liveBefore); expect(w.snap.replayViewing).toBe(false);
    expect(b.snap.view?.target ?? null).not.toBe('replay'); expect(w.snap.view?.target ?? null).not.toBe('replay');
    // the packet store is fed by the replay and served for target=replay
    const pk = await (await fetch(`http://127.0.0.1:${srv.port}/api/packets?target=replay`)).json() as any;
    expect(pk.target).toBe('replay'); expect(pk.packets.some((x: any) => x.count > 0)).toBe(true);
    // b chooses to view it
    b.send({ type: 'select', target: 'replay' });
    await b.wait(() => b.snap.view?.target === 'replay' && b.snap.replayViewing, 'b views replay');
    expect(w.snap.selected).toBe(liveBefore);
    // b goes back to live by itself; a still views the replay
    b.send({ type: 'select', target: liveBefore });
    await b.wait(() => !b.snap.replayViewing, 'b left');
    expect(a.snap.replayViewing).toBe(true);
    // closing returns a to the live target, the others never moved
    a.send({ type: 'replay_close' });
    await a.wait(() => a.snap.replay === null && !a.snap.replayViewing && a.snap.selected === liveBefore, 'a back to live');
    expect(w.snap.selected).toBe(liveBefore);
    for (const c of [a, b, w]) c.ws.close();
  });

  it('serves the session list, a streamed CSV and a label over http', async () => {
    const base = `http://127.0.0.1:${srv.port}/api/data`;
    const list = await (await fetch(`${base}/sessions`)).json() as any;
    expect(list.sessions.find((x: any) => x.missionId === ID)).toMatchObject({ source: 'phone', packets: 146, durationS: 120 });
    const res = await fetch(`${base}/export.csv?session=${ID}&channels=BATT_SOC.eff&resample=60`);
    expect(res.headers.get('content-type')).toMatch(/text\/csv/);
    expect(res.headers.get('content-disposition')).toContain(`${ID}-phone-data.csv`);
    const lines = (await res.text()).trim().split('\n');
    expect(lines[0]).toMatch(/^utc,mission_time_s,mission_utc,BATT_SOC\.eff \[%\]$/);
    expect(lines).toHaveLength(1 + 3);
    expect((await fetch(`${base}/export.csv?session=${ID}&channels=NOPE`)).status).toBe(400);
    expect((await fetch(`${base}/label?session=${ID}&role=operator`, { method: 'POST', body: '{"label":"x"}' })).status).toBe(403);
    expect((await fetch(`${base}/label?session=${ID}&role=instructor`, { method: 'POST', body: '{"label":"Lab 2"}' })).status).toBe(200);
    expect(readFileSync(join(sdir, ID, 'label.json'), 'utf8')).toContain('Lab 2');
  });

  it('keeps the wall display read-only for replay controls', async () => {
    const c = consoleWs('operator', 'WALL'); await c.opened;
    await c.wait(() => !!c.snap, 'snapshot');
    c.send({ type: 'replay_open', session: ID });
    await c.wait(() => c.notices.some((n) => /read-only/.test(n)), 'notice');
    expect(c.snap.replay).toBeNull();
    c.ws.close();
  });
});

describe('replay of a long session', () => {
  // 60 000 housekeeping packets, one per second (a 16 h 40 min session), written once; the replay keeps at most one window in memory
  const N = 60_000, WINDOW = 2_000;
  let big: string;
  beforeAll(() => {
    big = mkdtempSync(join(tmpdir(), 'klsat-replay-big-'));
    const id = 'm-20260102-01'; mkdirSync(join(big, id));
    const first = JSON.parse(readFileSync(join(dir, ID, 'packets.jsonl'), 'utf8').split('\n')[0]);
    const lines: string[] = [];
    for (let k = 0; k < N; k++) lines.push(JSON.stringify({ ...first, t: T0 + k * 1000 }));
    writeFileSync(join(big, id, 'packets.jsonl'), lines.join('\n') + '\n');
  });
  afterAll(() => rmSync(big, { recursive: true, force: true }));

  it('feeds every packet while holding only one window, and seeks back through a re-read', async () => {
    const h = host(); let fedTotal = 0;
    const feed = h.replayFeed.bind(h);
    h.replayFeed = (c: Uint8Array[]) => { fedTotal += c.length; feed(c); };
    const r = new Replay(h, big, 'm-live', () => 0, 10_000, WINDOW);
    expect(await r.openSession('m-20260102-01')).toBeNull();
    expect(r.current()!.packets).toBe(N);
    expect(r.held).toBeLessThanOrEqual(WINDOW);
    r.seek(T0 + (N - 1) * 1000);
    await r.settled();
    expect(fedTotal).toBe(N);
    expect(r.current()!.fed).toBe(N);
    expect(r.peakHeld).toBeLessThanOrEqual(WINDOW);
    expect(r.held).toBeLessThanOrEqual(WINDOW);
    // back to a point near the start: the replay target restarts and the log is read again from the top
    fedTotal = 0;
    r.seek(T0 + 4_999_000);
    await r.settled();
    expect(r.current()!.fed).toBe(5_000);
    expect(fedTotal).toBe(5_000);
    expect(r.peakHeld).toBeLessThanOrEqual(WINDOW);
    r.close();
  });
});
