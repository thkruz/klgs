import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { TrackingPass } from '@klgs/mission/api';
import { encode } from '@klgs/mission-klsat/codec';
import { readTdm } from '@klgs/tracking-data';
import { startServer } from '../src/app';
import type { RunningServer } from '../src/app';
import { Ground } from '../src/ground';
import { PASS_SECONDS, craftStateAt, passMeta, passStartMs } from './passHarness';

const dirs: string[] = [];
let srv: RunningServer | null = null;
afterEach(async () => { await srv?.close(); srv = null; for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const folder = () => { const dir = mkdtempSync(join(tmpdir(), 'klgs-track-')); dirs.push(dir); return dir; };
const hello = JSON.parse(JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/protocol/hello-fixtures.json'), 'utf8')).find((f: { name: string }) => f.name === 'hello-sim-klsat-2').text);
/** The middle of the recorded pass, and of another one of the same window. */
const PEAK = passStartMs + (PASS_SECONDS / 2) * 1000;
const OTHER = (() => { const p = passMeta.passes[0], q = passMeta.passes[1]; return PEAK + ((p.aosS + p.losS) - (q.aosS + q.losS)) * 500; })();

/** A fake craft on a modeled radio link. */
function craft(g: Ground) {
  g.flightConnected('sim', { send: () => undefined, close: () => undefined } as never);
  g.flightText('sim', JSON.stringify(hello));
  let seq = 0;
  const state = (utcMs: number) => g.flightText('sim', JSON.stringify(craftStateAt(utcMs)));
  const hk = (utcMs: number, missionElapsedS: number) => {
    const ch = { physical: null, simulated: 80, effective: 80, source: 2, policy: 1, quality: 0, sampleAgeMs: 0 };
    g.flightBinary('sim', encode({ kind: 'housekeeping', utcMs, playback: false, seq: seq++, mode: 1, missionElapsedS, contact: 1, sun: 2, linkMode: 1, channels: Array(7).fill(ch), imageCount: 0, lastImageId: 0, captureState: 0, recorderDepth: 0, bootCount: 1 } as never));
  };
  return { state, hk };
}

function rig(dir = folder(), resumeSession?: string) {
  const at = { ms: PEAK };
  const g = new Ground({ sessionsDir: dir, schedulesDir: join(__dirname, '..', 'schedules'), port: 0, hosts: [], liveSchedule: true, ootkVersion: 'test', resumeSession, now: () => at.ms, clock: () => 0 });
  const c = craft(g);
  /** One second of the server with the craft at [utcMs] of its orbit. */
  const step = (ms: number, utcMs = ms) => { at.ms = ms; c.state(utcMs); g.radioTick(); };
  const view = () => g.snapshot('instructor', 0).view!;
  /** A craft that runs no schedule reports its real clock. */
  const start = (ms = PEAK) => { at.ms = ms; c.hk(ms, 0); };
  return { g, at, dir, step, view, start, ...c };
}

describe('tracking data of a session', () => {
  it('holds what the radio view showed, and nothing of the truth of the simulation', () => {
    const r = rig(); r.step(PEAK - 1000); expect(r.g.tracking.list()).toEqual([]); // no housekeeping, so the mission time is unknown
    r.start();
    const seen = [0, 1, 2].map((i) => { r.step(PEAK + i * 1000); return { radio: r.view().radio!, truth: r.g.snapshot('instructor', 0).instructor!.link!.now }; });
    expect(seen[0].radio.state).toBe('locked');
    const text = r.g.tracking.tdm(r.at.ms)!;
    const [segment] = readTdm(text).segments;
    expect(segment.metadata).toMatchObject({ PARTICIPANT_1: passMeta.station.name, PARTICIPANT_2: hello.craft.name });
    expect(new Set(segment.observations.map((o) => o.keyword))).toEqual(new Set(['TRANSMIT_FREQ_2', 'ANGLE_1', 'ANGLE_2', 'RECEIVE_FREQ', 'CARRIER_POWER', 'PC_N0']));
    expect(segment.observations).toHaveLength(16);
    seen.forEach(({ radio }, i) => {
      const [az, el, hz, power, cn0] = segment.observations.slice(1 + i * 5).map((o) => o.value as number);
      expect(segment.observations[1 + i * 5].time).toBe(PEAK + i * 1000);
      expect(az).toBeCloseTo(radio.dish!.azDeg, 3); expect(el).toBeCloseTo(radio.dish!.elDeg, 3);
      expect(hz).toBeCloseTo(radio.frequencyHz + radio.dopplerHz!, 2); expect(power).toBeCloseTo(radio.carrierDbm! - 30, 1);
      expect(cn0).toBeCloseTo(radio.ebN0Db! + 10 * Math.log10(radio.bitRateBps), 1);
    });
    expect(text).not.toMatch(/RANGE/);
    // the craft flies behind its prediction, so its true direction is not the one of the dish
    const truth = seen[0].truth!;
    expect(truth.azDeg.toFixed(4)).not.toBe(seen[0].radio.dish!.azDeg.toFixed(4));
    expect(text).not.toContain(truth.azDeg.toFixed(4)); expect(text).not.toContain(truth.rangeKm.toFixed(3));
  });

  it('starts a new pass for another contact and for a clock that was set, and has them again after a restart', () => {
    const r = rig(); r.start();
    r.step(PEAK); r.step(PEAK + 1000);
    r.step(OTHER); r.step(OTHER + 1000);
    expect(r.g.tracking.list().map((p) => [p.id, p.samples])).toEqual([['sim-1', 2], ['sim-2', 2]]);
    // The clock goes back to the first pass. Nothing is recorded until the craft has confirmed the schedule.
    const now = OTHER + 2000;
    r.at.ms = now; r.hk(now, 0);
    expect(r.g.handleMessage('instructor', { type: 'time_set', utcMs: PEAK }, 'FLIGHT')).toBeNull();
    r.step(now + 1000, PEAK);
    expect(r.g.tracking.list()).toHaveLength(2);
    r.g.flightText('sim', JSON.stringify({ type: 'schedule_ack', missionId: r.g.missionId }));
    r.at.ms = now + 5000; r.hk(now + 5000, 5); r.step(now + 6000, PEAK + 6000);
    const third = r.g.tracking.list()[2];
    expect([third.id, third.startUtcMs]).toEqual(['sim-3', PEAK + 6000]);
    for (const s of readTdm(r.g.tracking.tdm(now)!).segments) {
      const times = s.observations.map((o) => o.time);
      expect(times).toEqual([...times].sort((a, b) => a - b));
    }
    r.g.close();
    const again = rig(r.dir, r.g.missionId);
    expect(again.g.tracking.list()).toEqual(r.g.tracking.list());
    again.g.close();
  });

  it('keeps one pass when the schedule is extended at 60x, with the time by which the dish is pointed', () => {
    const r = rig(); r.start(); const start = PEAK - 12 * 3_600_000 + 30_000; let real = PEAK;
    expect(r.g.handleMessage('instructor', { type: 'time_set', utcMs: start, rate: 60 }, 'FLIGHT')).toBeNull();
    const ack = () => r.g.flightText('sim', JSON.stringify({ type: 'schedule_ack', missionId: r.g.missionId }));
    const sent = () => (r.g as unknown as { t: { sim: { scheduleSent: { schedule: { startUtcMs: number } } } } }).t.sim.scheduleSent.schedule.startUtcMs;
    ack(); let extended = 0, from = sent();
    // 720 s of real time are 12 h of mission time; the contact is around their end
    for (real = PEAK + 715_000; real < PEAK + 724_000; real += 250) {
      const utcMs = start + (real - PEAK) * 60 + 900;
      r.at.ms = real; r.hk(real, Math.floor((utcMs - from) / 1000)); r.step(real, utcMs); r.g.timeTick();
      if (sent() !== from) { from = sent(); extended++; ack(); }
    }
    expect(extended).toBe(1);
    const list = r.g.tracking.list(); expect(list).toHaveLength(1); expect(list[0].samples).toBeGreaterThan(20);
    expect((list[0].startUtcMs - start) % 1000).toBe(900);
    const angles = readTdm(r.g.tracking.tdm(real)!).segments[0].observations.filter((o) => o.keyword === 'ANGLE_2').map((o) => o.time);
    expect(angles).toEqual([...new Set(angles)].sort((a, b) => a - b));
  });

  it('loses no pass after a line that a killed server left half written', () => {
    // only a session that sent a schedule can be resumed
    const fly = (r: ReturnType<typeof rig>, ms: number) => {
      r.g.flightText('sim', JSON.stringify({ type: 'schedule_ack', missionId: r.g.missionId }));
      r.at.ms = ms; r.hk(ms, Math.round((ms - OTHER) / 1000)); r.step(ms + 1000);
    };
    const r = rig(); r.start(OTHER);
    expect(r.g.handleMessage('instructor', { type: 'time_set', utcMs: OTHER }, 'FLIGHT')).toBeNull();
    fly(r, OTHER + 1000); r.g.close();
    appendFileSync(join(r.dir, r.g.missionId, 'tracking.jsonl'), '{"id":"sim-1","s":[17');
    const second = rig(r.dir, r.g.missionId); fly(second, PEAK); second.g.close();
    const third = rig(r.dir, r.g.missionId); expect(third.g.tracking.list().map((p) => [p.id, p.samples])).toEqual([['sim-1', 1], ['sim-2', 1]]); third.g.close();
  });

  const get = (port: number, path: string, headers: Record<string, string> = {}) => new Promise<{ status: number; type: string; name: string; text: string }>((ok, fail) => {
    http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      let text = ''; res.on('data', (d) => { text += d; });
      res.on('end', () => ok({ status: res.statusCode!, type: String(res.headers['content-type']), name: String(res.headers['content-disposition']), text }));
    }).on('error', fail);
  });

  it('is given out over HTTP to this computer only', async () => {
    srv = await startServer({ port: 0, devToken: 'dev', sessionsDir: folder(), broadcastMs: 100, quiet: true });
    const { ground, port } = srv;
    const empty = await get(port, '/api/tracking.tdm');
    expect([empty.status, empty.text]).toEqual([404, expect.stringMatching(/cable link/)]);
    const c = craft(ground); c.hk(Date.now(), 0); c.state(PEAK); ground.radioTick();
    const list = JSON.parse((await get(port, '/api/tracking')).text) as TrackingPass[];
    expect(list).toHaveLength(1); expect(list[0]).toMatchObject({ id: 'sim-1', target: 'sim', samples: expect.any(Number) });
    const file = await get(port, '/api/tracking.tdm?pass=sim-1');
    expect([file.status, file.type, file.name]).toEqual([200, 'text/plain', `attachment; filename="${ground.missionId}-tracking-sim-1.tdm"`]);
    expect(readTdm(file.text).segments).toHaveLength(1);
    expect((await get(port, '/api/tracking.tdm?target=sim')).status).toBe(200);
    expect((await get(port, '/api/tracking.tdm?target=phone')).status).toBe(404);
    for (const path of ['/api/tracking', '/api/tracking.tdm']) expect((await get(port, path, { host: 'ground.example' })).status).toBe(403);
  });
});
