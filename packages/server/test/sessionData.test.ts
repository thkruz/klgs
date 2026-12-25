import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { channelAvailability, listSessionSummaries, writeCommandsCsv, writeCsv, writeLabel, writeLimitsCsv } from '../src/sessionData';

const FIXTURE = fileURLToPath(new URL('./fixtures/recorded/', import.meta.url));
const ID = 'm-20260101-01';
const T0 = Date.UTC(2026, 0, 1);
let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'klsat-data-')); cpSync(FIXTURE, dir, { recursive: true }); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function csv(o: Parameters<typeof writeCsv>[2]) {
  let text = '';
  await writeCsv(dir, ID, o, (c) => { text += c; });
  const rows = text.trimEnd().split('\n').map((l) => l.split(','));
  return { header: rows[0], rows: rows.slice(1) };
}

describe('CSV export', () => {
  it('writes UTC and mission time first, then one column per channel with its unit in the header', async () => {
    const { header, rows } = await csv({ target: 'phone', channels: ['BATT_SOC.eff', 'BATT_V.phys'] });
    expect(header[0]).toBe('utc');
    expect(header[1]).toBe('mission_time_s');
    expect(header[2]).toBe('mission_utc');
    expect(header[3]).toMatch(/^BATT_SOC\.eff \[.+\]$/);
    expect(header[4]).toMatch(/^BATT_V\.phys \[.+\]$/);
    expect(rows).toHaveLength(121);
    expect(rows[0][0]).toBe('2026-01-01T00:00:00.000Z');
    expect(rows[0][1]).toBe('1000');
    expect(rows[10][1]).toBe('1010');
    expect(Number(rows[0][3])).toBeCloseTo(80, 3);
    expect(Number(rows[100][3])).toBeCloseTo(75, 3);
  });

  it('honours the time range', async () => {
    const { rows } = await csv({ target: 'phone', channels: ['BATT_SOC.eff'], fromMs: T0 + 10_000, toMs: T0 + 19_000 });
    expect(rows).toHaveLength(10);
    expect(rows[0][0]).toBe('2026-01-01T00:00:10.000Z');
  });

  it('leaves a cell empty where a channel has no sample at that time (no resampling)', async () => {
    const { rows } = await csv({ target: 'phone', channels: ['BATT_SOC.eff', 'GPS_SIM_LAT'] });
    // GPS comes every 5 s with the housekeeping timestamp: 121 rows, GPS filled in 25 of them
    expect(rows).toHaveLength(121);
    expect(rows.filter((r) => r[4] !== '')).toHaveLength(25);
    expect(rows.find((r) => r[0] === '2026-01-01T00:00:01.000Z')![4]).toBe('');
    expect(Number(rows.find((r) => r[0] === '2026-01-01T00:00:05.000Z')![4])).toBeCloseTo(10.5, 3);
  });

  it('resamples with last-value hold and a fixed interval', async () => {
    const { rows } = await csv({ target: 'phone', channels: ['BATT_SOC.eff', 'GPS_SIM_LAT'], resampleS: 10 });
    expect(rows).toHaveLength(13); // 0 .. 120 s
    expect(rows[1][0]).toBe('2026-01-01T00:00:10.000Z');
    expect(Number(rows[1][4])).toBeCloseTo(10.5, 3);
    expect(Number(rows[3][3])).toBeCloseTo(80 - 30 * 0.05, 3);
    const two = await csv({ target: 'phone', channels: ['GPS_SIM_LAT'], resampleS: 2 });
    expect(two.rows).toHaveLength(61);
    expect(two.rows[1][3]).toBe('10.5'); // t = 2 s holds the value from 0 s
  });

  it('blanks a held value once it is older than the hold limit', async () => {
    const { rows } = await csv({ target: 'phone', channels: ['GPS_SIM_LAT'], resampleS: 1, holdMaxS: 2 });
    expect(rows.find((r) => r[0] === '2026-01-01T00:00:07.000Z')![3]).toBe('10.5'); // 2 s after the sample at 5 s
    expect(rows.find((r) => r[0] === '2026-01-01T00:00:08.000Z')![3]).toBe('');     // 3 s old
  });

  it('rejects an unknown channel', async () => {
    await expect(csv({ target: 'phone', channels: ['NOPE'] })).rejects.toThrow(/unknown channel/);
  });

  it('exports real coordinates only from packets recorded with the real-coordinates switch on', async () => {
    const { header, rows } = await csv({ target: 'phone', channels: ['GPS_REAL_LAT', 'GPS_REAL_LON', 'GPS_REAL_ALT'] });
    expect(header).toHaveLength(6);
    // the first 50 s were recorded with the switch off (the fixture even carries junk finite numbers there): nothing is exported
    expect(rows.every((r) => Date.parse(r[0]) >= T0 + 50_000)).toBe(true);
    expect(rows.map((r) => r[3])).not.toContain('77.7');
    expect(rows.length).toBe(15);
    expect(Number(rows[0][3])).toBeCloseTo(1.25, 3);
    const all = readFileSync(join(dir, ID, 'packets.jsonl'), 'utf8');
    expect(all.length).toBeGreaterThan(0);
  });

  it('exports no real-coordinate value at all for a session where the switch was never on', async () => {
    const { rows } = await csv({ target: 'phone', channels: ['GPS_REAL_LAT'], toMs: T0 + 49_000 });
    expect(rows).toHaveLength(0);
  });
});

describe('command and limit logs, listing, labels', () => {
  it('exports the command timeline', async () => {
    let t = '';
    const n = await writeCommandsCsv(dir, ID, (c) => { t += c; });
    expect(n).toBe(2);
    const lines = t.trim().split('\n');
    expect(lines[0]).toBe('utc,target,event,command,args,commandId,role,position,reason,mission_utc');
    expect(lines[1]).toContain('sent,PING');
    expect(lines[2]).toContain('refused,CAPTURE');
    expect(lines[2]).toContain('no contact');
  });

  it('leaves the faults the instructor injected out of the command timeline', async () => {
    const d = mkdtempSync(join(tmpdir(), 'klsat-data-')); const sid = 'm-20260101-09';
    try {
      mkdirSync(join(d, sid));
      const sent = (commandId: number, name: string, args: object, role: string) => ({ t: T0, kind: 'command_sent', target: 'sim', detail: { commandId, name, args, role, position: 'FLIGHT' } });
      const done = (commandId: number) => ({ t: T0 + 1000, kind: 'verification', target: 'sim', detail: { commandId, stage: 'completed', reason: null } });
      const events = [sent(1, 'SET_FAULT', { fault: 1, active: 1 }, 'instructor'), sent(2, 'PING', {}, 'operator'), done(1), done(2),
        { t: T0, kind: 'command_refused', target: 'sim', detail: { name: 'SET_FAULT', reason: 'no contact' } }];
      writeFileSync(join(d, sid, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
      let t = '';
      expect(await writeCommandsCsv(d, sid, (c) => { t += c; })).toBe(2);
      expect(t).not.toContain('SET_FAULT');
      expect(t.trim().split('\n').slice(1).map((l) => l.split(',').slice(2, 6))).toEqual([['sent', 'PING', '{}', '2'], ['completed', 'PING', '', '2']]);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it('leaves every instructor command out, by the mark and in recordings without it', async () => {
    const d = mkdtempSync(join(tmpdir(), 'klsat-data-')); const sid = 'm-20260101-09';
    try {
      mkdirSync(join(d, sid));
      const of = (kind: string, detail: object, instructor?: boolean) => ({ t: T0, kind, target: 'sim', detail, instructor });
      const events = [...['SET_OVERRIDE', 'CLEAR_OVERRIDE', 'SET_GPS'].flatMap((name, i) => [of('command_sent', { commandId: i + 1, name, role: 'instructor' }), of('verification', { commandId: i + 1, stage: 'completed' })]),
        of('command_sent', { commandId: 8, name: 'PING', role: 'operator' }), of('verification', { commandId: 9, stage: 'completed' }, true)];
      writeFileSync(join(d, sid, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
      let t = '';
      expect(await writeCommandsCsv(d, sid, (c) => { t += c; })).toBe(1);
      expect(t).toContain('sent,PING');
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it('exports the limit event log', async () => {
    let t = '';
    const n = await writeLimitsCsv(dir, ID, (c) => { t += c; });
    expect(n).toBe(1);
    expect(t).toContain('LIMIT,warning,EPS_SOC');
  });

  it('lists sessions with source, duration, packet count and a label kept in a sidecar file', async () => {
    writeLabel(dir, ID, 'Exercise 3');
    expect(existsSync(join(dir, ID, 'label.json'))).toBe(true);
    const list = await listSessionSummaries(dir, 'm-other');
    const s = list.find((x) => x.missionId === ID)!;
    expect(s).toMatchObject({ label: 'Exercise 3', source: 'phone', packets: 146, durationS: 120, live: false });
    expect(s.bytes).toBeGreaterThan(1000);
  });

  it('counts the points of each channel in a session', async () => {
    const av = await channelAvailability(dir, ID, 'phone');
    expect(av.find((a) => a.id === 'BATT_SOC.eff')!.count).toBe(121);
    expect(av.find((a) => a.id === 'GPS_REAL_LAT')!.count).toBe(15);
  });

  it('refuses to label a session that does not exist', () => {
    expect(() => writeLabel(dir, 'm-19990101-01', 'x')).toThrow();
    expect(() => writeLabel(dir, '../x', 'x')).toThrow();
  });
});
