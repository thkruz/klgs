import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ClientMessage, Role } from '@klgs/mission/api';
import { encode } from '@klgs/mission-klsat/codec';
import { KLSAT_TLE, OrbitModel } from '@klgs/passes';
import type { Schedule } from '@klgs/passes';
import { Ground } from '../src/ground';
import { writeCommandsCsv, writeCsv } from '../src/sessionData';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const hello = JSON.parse(JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/protocol/hello-fixtures.json'), 'utf8')).find((f: { name: string }) => f.name === 'hello-sim-klsat-2').text);
delete hello.craft.radio; // no modeled radio link: every frame arrives
const NOW = Date.UTC(2026, 11, 23, 19, 0, 0);

function rig() {
  const at = { ms: NOW };
  const dir = mkdtempSync(join(tmpdir(), 'klgs-time-')); dirs.push(dir);
  const reopen = () => new Ground({ sessionsDir: dir, schedulesDir: join(__dirname, '..', 'schedules'), port: 0, hosts: [], liveSchedule: true, ootkVersion: 'test', now: () => at.ms, clock: () => 0 });
  const g = reopen(), schedules: Schedule[] = [];
  const connect = () => {
    g.flightConnected('sim', { send: (d: unknown) => { if (typeof d === 'string') { const m = JSON.parse(d); if (m.type === 'schedule') schedules.push(m); } }, close: () => undefined } as never);
    g.flightText('sim', JSON.stringify(hello));
    schedules.length = 0;
  };
  const hk = (linkMode: 0 | 1, soc: number, utcMs = NOW, missionElapsedS = 0, seq = 0) => {
    const ch = { physical: null, simulated: soc, effective: soc, source: 2, policy: 1, quality: 0, sampleAgeMs: 0 };
    g.flightBinary('sim', encode({ kind: 'housekeeping', utcMs, playback: false, seq, mode: 1, missionElapsedS, contact: 1, sun: 2, linkMode, channels: Array(7).fill(ch), imageCount: 0, lastImageId: 0, captureState: 0, recorderDepth: 0, bootCount: 1 } as never));
  };
  const say = (m: ClientMessage, role: Role = 'instructor') => g.handleMessage(role, m, 'FLIGHT');
  return { g, dir, reopen, at, connect, hk, say, schedules };
}

describe('the instructor sets the time', () => {
  it('sends a schedule that starts exactly there, with the orbit, light and contact of that moment', () => {
    const r = rig(); r.connect(); r.hk(0, 63);
    const utcMs = NOW + 47 * 60_000;
    expect(r.say({ type: 'time_set', utcMs, rate: 10 })).toBeNull();
    expect(r.schedules).toHaveLength(1);
    const s = r.schedules[0]; const m = new OrbitModel(KLSAT_TLE); const at = m.position(utcMs);
    expect(s).toMatchObject({ startUtcMs: utcMs, rate: 10, linkMode: 'ENGINEERING', keepState: true });
    expect(s.power.initialSocPct).toBe(63);
    expect(s.track!.samples[0][0]).toBeCloseTo(at.latDeg, 1); expect(s.track!.samples[0][1]).toBeCloseTo(at.lonDeg, 1);
    expect(s.initial).toEqual({ contact: m.look(utcMs).contact, sun: { umbra: 0, penumbra: 1, sunlit: 2 }[m.sun(utcMs)] });
    expect(s.events.some((e) => e.kind === 'CAPTURE')).toBe(false);
  });
  it('keeps the link mode of the craft, also in a mission link, and can be used again at once', () => {
    const r = rig(); r.connect(); r.hk(1, 80);
    expect(r.say({ type: 'time_set', utcMs: NOW })).toBeNull(); expect(r.say({ type: 'time_set', utcMs: NOW - 3_600_000 })).toBeNull();
    expect(r.schedules.map((s) => [s.linkMode, s.rate, s.startUtcMs])).toEqual([['MISSION', 1, NOW], ['MISSION', 1, NOW - 3_600_000]]);
  });
  it('keeps a link mode that was chosen a moment ago, before the craft has reported it', () => {
    const r = rig(); r.connect(); r.hk(0, 80);
    expect(r.say({ type: 'link_mode', mode: 'MISSION' })).toBeNull(); expect(r.say({ type: 'time_set', utcMs: NOW })).toBeNull();
    r.g.flightText('sim', JSON.stringify({ type: 'schedule_ack', missionId: r.g.missionId })); expect(r.say({ type: 'time_set', utcMs: NOW })).toBeNull();
    expect(r.schedules.map((s) => s.linkMode)).toEqual(['MISSION', 'MISSION', 'MISSION']);
    // what the craft reports later counts again: it lost the schedule and is back on the cable
    r.g.flightText('sim', JSON.stringify({ type: 'schedule_ack', missionId: r.g.missionId })); r.at.ms += 2000; r.hk(0, 80, r.at.ms, 0, 1);
    r.say({ type: 'time_set', utcMs: NOW }); expect(r.schedules.at(-1)!.linkMode).toBe('ENGINEERING');
  });
  it('extends the schedule before it ends, from the moment the clock shows', () => {
    const r = rig(); r.connect(); r.hk(0, 80); r.say({ type: 'time_set', utcMs: NOW, rate: 60 }); const realS = r.schedules[0].validForS / 60;
    r.at.ms = NOW + (realS - 40) * 1000; r.g.timeTick(); expect(r.schedules).toHaveLength(1);
    r.at.ms = NOW + (realS - 20) * 1000; r.g.timeTick(); r.g.timeTick(); expect(r.schedules).toHaveLength(2);
    expect(r.schedules[1]).toMatchObject({ startUtcMs: NOW + (realS - 20) * 60_000, rate: 60, keepState: true });
  });
  it('says what mission time the stamps mean, also in the downloads, and keeps the passes flown before a move', async () => {
    const r = rig(); r.connect(); let n = 0;
    const fly = (missionS: number) => { r.at.ms += 1000; r.hk(0, 80, r.at.ms, missionS, n++); };
    const go = (utcMs: number, rate: number) => { r.say({ type: 'time_set', utcMs, rate }); r.g.flightText('sim', JSON.stringify({ type: 'schedule_ack' })); };
    go(NOW + 86_400_000, 1);
    const flown = r.g.passRecord('sim')!.passes[0], startMs = flown.startMs - 60_000;
    go(startMs, 60); const sentAt = r.at.ms;
    for (const s of [60, 120, 180]) fly(s);
    const movedAt = r.at.ms += 500;
    go(NOW - 86_400_000, 1); fly(1); fly(2);
    const back = r.at.ms;

    expect(r.g.clockParts('sim')).toEqual([
      { fromMs: sentAt, missionMs: startMs, rate: 60 }, { fromMs: movedAt, missionMs: NOW - 86_400_000, rate: 1 },
    ]);
    const csv = async (write: (c: (t: string) => void) => Promise<unknown>) => { let t = ''; await write((c) => { t += c; }); return t.trimEnd().split('\n').map((l) => l.split(',')); };
    const rows = (await csv((c) => writeCsv(r.dir, r.g.missionId, { target: 'sim', channels: ['BATT_SOC.eff'] }, c))).slice(1);
    expect(rows.map((x) => x[2])).toEqual([startMs + 60_000, startMs + 120_000, startMs + 180_000, NOW - 86_400_000 + 1000, NOW - 86_400_000 + 2000].map((ms) => new Date(ms).toISOString()));
    expect(r.g.historyCsv().trimEnd().split('\n').at(-1)).toMatch(new RegExp(`${new Date(NOW - 86_400_000 + 2000).toISOString()}$`));

    const [first, now, ...none] = r.g.passRecords('sim').slice(-2);
    expect(none).toEqual([]);
    expect(first).toMatchObject({ startUtcMs: startMs, rate: 60, sentAtMs: sentAt, endedAtMs: movedAt });
    expect(first.passes.map((p) => Math.abs(p.startMs - flown.startMs) <= 2000)).toEqual([true]);
    expect(now).toMatchObject({ startUtcMs: NOW - 86_400_000, endedAtMs: null });
    // A restarted server knows the same.
    r.g.close(); r.at.ms = back + 1000;
    const again = r.reopen(); expect(again.passRecords('sim').map((p) => p.sentAtMs)).toEqual(r.g.passRecords('sim').map((p) => p.sentAtMs));
    await again.restoreHistory(); expect(again.clockParts('sim')).toEqual(r.g.clockParts('sim'));
    // A schedule of another flight starts the list again.
    r.say({ type: 'schedule_generate' } as ClientMessage); r.say({ type: 'schedule_send' } as ClientMessage);
    expect(r.g.passRecords('sim')).toHaveLength(1);
  });
  describe('knows the mission time of', () => {
    const flying = () => {
      const r = rig(); r.connect(); let n = 0;
      const send = (utcMs: number, missionS: number, playback = false) => {
        const ch = { physical: null, simulated: 80, effective: 80, source: 2, policy: 1, quality: 0, sampleAgeMs: 0 };
        r.g.flightBinary('sim', encode({ kind: 'housekeeping', utcMs, playback, seq: n++, mode: 1, missionElapsedS: missionS, contact: 1, sun: 2, linkMode: 0, channels: Array(7).fill(ch), imageCount: 0, lastImageId: 0, captureState: 0, recorderDepth: 0, bootCount: 1 } as never));
      };
      const go = (utcMs: number, rate = 1) => { r.say({ type: 'time_set', utcMs, rate }); r.g.flightText('sim', JSON.stringify({ type: 'schedule_ack' })); return r.at.ms; };
      const rows = async (at = r.at.ms) => {
        const text: string[] = []; await writeCsv(r.dir, r.g.missionId, { target: 'sim', channels: ['BATT_SOC.eff'], playback: true } as never, (c) => { text.push(c); });
        return text.join('').trimEnd().split('\n').slice(1).map((l) => l.split(',')).filter((x) => x[0] === new Date(at).toISOString());
      };
      return { ...r, send, go, rows };
    };
    it('what the craft recorded after a move and before its first live packet', async () => {
      const r = flying(); r.go(NOW); r.at.ms += 1000; r.send(r.at.ms, 1);
      const to = NOW + 86_400_000, movedAt = r.go(to);
      r.at.ms += 300_000; r.send(r.at.ms, 300); r.send(movedAt + 100_000, 100, true);
      expect(r.g.clockParts('sim').at(-1)).toEqual({ fromMs: movedAt, missionMs: to, rate: 1 });
      expect((await r.rows(movedAt + 100_000)).map((x) => x[2])).toEqual([new Date(to + 100_000).toISOString()]);
      expect(r.g.historyCsv()).toContain(new Date(to + 100_000).toISOString());
    });
    it('a new point: the clock is there with the points', () => {
      const r = flying(), seen: unknown[] = []; r.g.onHistoryAppend(() => seen.push(r.g.clockParts('sim').at(-1)));
      const movedAt = r.go(NOW + 3_600_000); r.at.ms += 1000; r.send(r.at.ms, 1);
      expect(seen).toEqual([{ fromMs: movedAt, missionMs: NOW + 3_600_000, rate: 1 }]);
    });
    it('a small move at a high rate', () => {
      const r = flying(); r.go(NOW, 60); r.at.ms += 10_000; r.send(r.at.ms, 600);
      const movedAt = r.go(NOW + 600_000 - 120_000, 60); r.at.ms += 1000; r.send(r.at.ms, 60);
      expect(r.g.clockParts('sim').at(-1)).toEqual({ fromMs: movedAt, missionMs: NOW + 480_000, rate: 60 });
    });
    it('a packet of the schedule before that comes after the answer to the new one: it moves nothing', async () => {
      const r = flying(); r.go(NOW); r.at.ms += 100_000; r.send(r.at.ms, 100);
      const movedAt = r.go(NOW + 7_200_000); r.at.ms += 500; r.send(movedAt - 100, 99); r.at.ms += 1500; r.send(r.at.ms, 2);
      expect(r.g.clockParts('sim').slice(1)).toEqual([{ fromMs: movedAt, missionMs: NOW + 7_200_000, rate: 1 }]);
      r.g.close(); const again = r.reopen(); await again.restoreHistory(); expect(again.clockParts('sim')).toEqual(r.g.clockParts('sim'));
    });
    it('nothing after the craft lost its schedule, and again when it has it', async () => {
      const r = flying(); const from = r.go(NOW); r.at.ms += 500; r.send(r.at.ms, 0); expect(r.g.clockParts('sim')).toEqual([]);
      r.at.ms = from + 5000; r.send(r.at.ms, 5); r.at.ms += 1000; const lostAt = r.at.ms; r.send(lostAt, 0); r.at.ms += 60_000; r.send(r.at.ms, 0);
      expect(r.g.historyCsv().trimEnd()).toMatch(/,$/); expect((await r.rows())[0][2]).toBe('');
      r.at.ms += 1000; r.send(r.at.ms, 67);
      const parts = [{ fromMs: from, missionMs: NOW, rate: 1 }, { fromMs: lostAt, missionMs: null, rate: 1 }, { fromMs: r.at.ms, missionMs: NOW + 67_000, rate: 1 }];
      expect(r.g.clockParts('sim')).toEqual(parts); r.g.close(); const again = r.reopen(); await again.restoreHistory(); expect(again.clockParts('sim')).toEqual(parts);
    });
    it('a time between two packets, in seconds too', async () => {
      const r = flying(); r.go(NOW, 60); r.at.ms += 10_000; r.send(r.at.ms, 600); const at = r.at.ms + 500; r.send(at, 630, true);
      expect((await r.rows(at)).map((x) => [x[1], x[2]])).toEqual([['630', new Date(NOW + 630_000).toISOString()]]);
    });
    it('events, when the clock of the craft is wrong, and packets after that clock went back', async () => {
      const r = flying(), ahead = 30_000; r.go(NOW, 60); r.at.ms += 10_000; r.send(r.at.ms + ahead, 600);
      r.say({ type: 'command', target: 'sim', name: 'PING' } as never, 'operator');
      let text = ''; await writeCommandsCsv(r.dir, r.g.missionId, (c) => { text += c; });
      expect(text.split('\n').find((l) => l.includes('PING'))).toMatch(new RegExp(`${new Date(NOW + 600_000).toISOString()}$`));
      const movedAt = r.go(NOW + 3_600_000); r.at.ms += 1000; r.send(r.at.ms - 3_600_000, 1);
      expect(r.g.clockParts('sim')).toEqual([{ fromMs: movedAt - 3_600_000, missionMs: NOW + 3_600_000, rate: 1 }]);
    });
  });
  it('leaves a generated schedule waiting, and the link mode that was chosen for it', () => {
    const r = rig(); r.connect(); r.hk(0, 80);
    expect(r.say({ type: 'schedule_generate', options: { rate: 30 } } as never)).toBeNull(); expect(r.say({ type: 'time_set', utcMs: NOW })).toBeNull();
    expect(r.say({ type: 'schedule_send' })).toBeNull(); expect(r.schedules.map((s) => [s.rate, !!s.keepState, s.linkMode])).toEqual([[1, true, 'ENGINEERING'], [30, false, 'MISSION']]);
  });
  describe('gives a picture the mission time of its capture', () => {
    const start = NOW + 47 * 60_000;
    const image = (imageId: number, capturedUtcMs: number) => ({ imageId, length: 5, crc32: imageId, capturedUtcMs });
    /** Time set to [start] at rate 10; the clock of the craft is [ahead] ms ahead of the ground's. */
    const flown = (ahead = 0) => {
      const r = rig(); r.connect(); r.hk(0, 80); r.say({ type: 'time_set', utcMs: start, rate: 10 }); let seq = 100;
      const ack = () => r.g.flightText('sim', JSON.stringify({ type: 'schedule_ack', missionId: r.g.missionId }));
      const hk = (missionElapsedS: number) => { r.at.ms += 100; r.hk(0, 80, r.at.ms + ahead, missionElapsedS, seq++); };
      const list = (...images: ReturnType<typeof image>[]) => {
        expect(r.say({ type: 'command', target: 'sim', name: 'LIST_IMAGES' } as never)).toBeNull();
        const { commandId } = r.g.snapshot('instructor', 0).view!.commands.filter((c) => c.name === 'LIST_IMAGES').sort((x, y) => y.commandId - x.commandId)[0];
        for (const stage of [1, 2]) r.g.flightBinary('sim', encode({ kind: 'verification', seq: seq++, utcMs: r.at.ms + ahead, playback: false, commandId, stage, reason: 0, payload: stage === 2 ? { type: 'list', images } : { type: 'none' } } as never));
        return Object.fromEntries(r.g.snapshot('instructor', 0).view!.imageCatalog.map((e) => [e.imageId, e.capturedMissionMs]));
      };
      return { ...r, ack, hk, list };
    };
    it('also when the clock of the craft is off, and none from before the clock was set', () => {
      for (const ahead of [0, 5000, -5000]) {
        const f = flown(ahead); f.ack(); f.at.ms = NOW + 59_900; f.hk(600);
        expect(f.list(image(1, NOW - 1000 + ahead), image(2, NOW + 20_000 + ahead))).toEqual({ 1: null, 2: start + 200_000 });
      }
    });
    it('none while the craft has not confirmed the schedule, and the right one after that', () => {
      const f = flown(); f.at.ms = NOW + 20_000; f.hk(3020); expect(f.list(image(1, NOW + 5000))).toEqual({ 1: null });
      f.ack(); f.hk(202); expect(f.list(image(1, NOW + 5000))).toEqual({ 1: start + 202_000 - (f.at.ms - NOW - 5000) * 10 });
    });
    it('none once the craft has lost the schedule', () => {
      const f = flown(); f.ack(); f.at.ms = NOW + 160_000; f.hk(0); expect(f.list(image(1, NOW + 40_000), image(2, f.at.ms))).toEqual({ 1: null, 2: null });
    });
    it('also for a picture from before the schedule was extended', () => {
      const f = flown(); f.ack(); f.at.ms = NOW + 59_900; f.hk(600);
      f.at.ms = NOW + (f.schedules[0].validForS / 10 - 20) * 1000; f.g.timeTick(); expect(f.schedules).toHaveLength(2);
      f.ack(); f.at.ms += 9900; f.hk(100);
      expect(f.list(image(1, NOW - 5000), image(2, NOW + 60_000))).toEqual({ 1: null, 2: start + 600_000 });
    });
  });
  it('refuses an operator, a bad value and a craft that is not connected', () => {
    const r = rig();
    expect(r.say({ type: 'time_set', utcMs: NOW })).toMatch(/no connected target/u);
    r.connect(); r.hk(0, 80);
    expect(r.say({ type: 'time_set', utcMs: NOW }, 'operator')).toBe('instructor only');
    for (const utcMs of [NaN, Infinity, 0, 'x', null]) expect(r.say({ type: 'time_set', utcMs } as never)).toMatch(/within one year/u);
    for (const rate of [0, -1, NaN, 1e6, 'x']) expect(r.say({ type: 'time_set', utcMs: NOW, rate } as never)).toMatch(/rate must be/u);
    expect(r.schedules).toHaveLength(0);
  });
});
