import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KLSAT_ELEMENTS, KLSAT_TLE, OrbitModel, WHITE_SANDS_STATION, buildTle } from '@klgs/passes';
import { Ground } from '../src/ground';
import type { GroundOptions } from '../src/ground';

type Id = 'sim' | 'phone';
const hello = JSON.parse(JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/protocol/hello-fixtures.json'), 'utf8')).find((f: any) => f.name === 'hello-sim-klsat-2').text);
/** A second simulated craft about three minutes behind the first one, on the connection that a phone would use. */
const BEHIND = buildTle({ ...KLSAT_ELEMENTS, meanAnomalyDeg: 348 });
const models = { sim: new OrbitModel(KLSAT_TLE), phone: new OrbitModel(BEHIND) };
const START = Date.UTC(2026, 11, 19, 6);
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function rig(options: Partial<GroundOptions> = {}, earlier?: { dir: string; realMs: number }) {
  const dir = earlier?.dir ?? mkdtempSync(join(tmpdir(), 'klsat-dish-')); if (!earlier) dirs.push(dir);
  let real = earlier?.realMs ?? START;
  const g = new Ground({
    sessionsDir: dir, schedulesDir: join(__dirname, '..', 'schedules'), port: 0, hosts: [], liveSchedule: true, ootkVersion: 'test', now: () => real,
    orbits: { 'klsat-behind': BEHIND }, ...options,
  });
  const clocks: Partial<Record<Id, { utcMs: number; atMs: number; rate: number }>> = {};
  const uploads: Record<Id, any[]> = { sim: [], phone: [] };
  const links = {} as Record<Id, { send(d: unknown): void; close(): void }>;
  const utc = (id: Id) => { const c = clocks[id]!; return c.utcMs + (real - c.atMs) * c.rate; };
  const connect = (id: Id, radio = true) => {
    links[id] = { send: (d) => {
      if (typeof d !== 'string') return;
      const m = JSON.parse(d); if (m.type !== 'schedule') return;
      uploads[id].push(m); clocks[id] = { utcMs: m.startUtcMs, atMs: real, rate: m.rate };
    }, close: () => undefined };
    g.flightConnected(id, links[id] as never);
    const h = structuredClone(hello); h.target = id;
    if (id === 'phone') h.craft = { ...h.craft, id: 'klsat-behind', name: 'KLSAT behind' };
    if (!radio) delete h.craft.radio;
    g.flightText(id, JSON.stringify(h));
  };
  const report = () => {
    for (const id of ['sim', 'phone'] as const) {
      if (!clocks[id]) continue;
      const utcMs = utc(id), e = models[id].sat.eci(new Date(utcMs))!, r = [e.position.x, e.position.y, e.position.z], n = Math.hypot(...r), [x, y, z] = r.map((c) => c / n) as [number, number, number];
      g.flightText(id, JSON.stringify({
        type: 'sim_state', utcMs, rate: clocks[id]!.rate, linkMode: 'MISSION', transmitting: true, rKm: r, vKmS: [e.velocity.x, e.velocity.y, e.velocity.z],
        q: [-y, x, 0, 1 + z].map((c) => c / Math.sqrt(2 + 2 * z)),
      }));
    }
    g.radioTick();
  };
  const say = (m: object, position: 'FLIGHT' | 'COMMS' | 'PAYLOAD' = 'COMMS', role: 'operator' | 'instructor' = 'operator') => g.handleMessage(role, m as never, position as never);
  /** The state shows the selected craft only. */
  const view = (id: Id): any => { const own = g as any, before = own.selected; own.selected = id; try { return g.snapshot('operator', 0, 'FLIGHT').view; } finally { own.selected = before; } };
  return {
    g, dir, uploads, connect, report, say, view, utc, links,
    get realMs() { return real; },
    setClock(id: Id, utcMs: number) { clocks[id] = { utcMs, atMs: real, rate: 1 }; },
    /** Both craft go to this mission time, at rate 1. */
    timeTo(utcMs: number, target: Id = 'sim') { g.handleMessage('instructor', { type: 'select', target } as never, 'FLIGHT' as never); expect(say({ type: 'time_set', utcMs, rate: 1 }, 'FLIGHT', 'instructor')).toBeNull(); report(); },
    run(seconds: number, each?: () => void) { for (let i = 0; i < seconds; i++) { real += 1000; report(); each?.(); } },
  };
}
type Rig = ReturnType<typeof rig>;

const both = (r: Rig) => { r.connect('sim'); expect(r.g.sendSchedule('sim')).toBe(true); r.connect('phone'); expect(r.g.sendSchedule('phone')).toBe(true); r.report(); };
/** Both craft in the middle of the first conflict over the first site, after the dish had time to get there. */
const inConflict = (r: Rig) => {
  both(r);
  r.timeTo(r.utc('sim'));
  const c = r.view('sim').dishPlan.conflicts.find((x: any) => x.fromMs > r.utc('sim') + 400_000 && x.toMs - x.fromMs > 200_000 && x.passes.every((p: any) => p.maxElevationDeg < 60));
  expect(c).toBeDefined();
  r.timeTo(c.fromMs - 60_000);
  r.run(90);
  return c;
};

describe('two spacecraft and one dish', () => {
  it('says nothing about assignments while only one craft has a modeled radio', () => {
    const r = rig(); r.connect('sim'); r.g.sendSchedule('sim'); r.connect('phone', false); r.report();
    expect(r.view('sim')).not.toHaveProperty('dishPlan');
    expect(r.view('sim')).not.toHaveProperty('sites');
  });

  it('brings a craft that comes later to the mission time of the first one', () => {
    const r = rig(); r.connect('sim'); r.g.sendSchedule('sim'); r.run(30);
    r.connect('phone'); r.g.sendSchedule('phone'); r.report();
    expect(Math.abs(r.utc('phone') - r.utc('sim'))).toBeLessThan(2000 * r.uploads.sim[0].rate);
    expect(r.uploads.phone.at(-1)).toMatchObject({ rate: r.uploads.sim[0].rate, tle: BEHIND });
    expect(r.uploads.sim).toHaveLength(1);
    expect(r.view('sim').dishPlan.isSameTime).toBe(true);
  });

  it('gives a craft with an orbit of its own that orbit with its first schedule, and the usual one to the other', () => {
    const r = rig(); r.connect('phone'); expect(r.g.sendSchedule('phone')).toBe(true); r.report();
    const sent = r.uploads.phone[0], pass = (r.g as any).t.phone.scheduleSent.meta.passes.find((p: any) => p.aosS > 60);
    expect(r.uploads.phone).toHaveLength(1);
    expect(sent.tle).toEqual(BEHIND);
    expect(sent.keepState).toBeUndefined();
    // The craft rises at the start of the listed pass; the usual orbit is somewhere else then.
    const rises = (m: OrbitModel) => [-15, 15].map((s) => m.look(sent.startUtcMs + (pass.aosS + s) * 1000).contact);
    expect(rises(models.phone)).toEqual([false, true]);
    expect(rises(models.sim)).not.toEqual([false, true]);
    const alone = rig(); alone.connect('sim'); alone.g.sendSchedule('sim');
    expect(alone.uploads.sim[0].tle).toEqual(KLSAT_TLE);
  });

  it('takes both craft along when the instructor sets the time', () => {
    const r = rig(); both(r);
    const to = START + 5 * 3600_000;
    r.timeTo(to, 'phone');
    expect([r.utc('sim'), r.utc('phone')]).toEqual([to, to]);
  });

  it('shows the conflict before the pass, the same one to both craft', () => {
    const r = rig(); both(r); r.timeTo(START);
    const [first] = r.view('sim').dishPlan.conflicts;
    expect(first.fromMs).toBeGreaterThan(START);
    expect(first).toMatchObject({ site: 'primary', passes: [{ target: 'sim' }, { target: 'phone', name: 'KLSAT behind' }] });
    // Both are above the mask at both ends of the common time, by the orbits themselves.
    for (const m of Object.values(models)) for (const at of [first.fromMs + 2000, first.toMs - 2000]) expect(m.look(at).contact).toBe(true);
    expect(r.view('phone').dishPlan).toEqual(r.view('sim').dishPlan);
  });

  it('lets the second craft wait, and gives it the dish on an assignment', () => {
    const r = rig(); inConflict(r);
    const radios = () => (['sim', 'phone'] as const).map((id) => r.view(id).radio.state);
    const chances = () => (['sim', 'phone'] as const).map((id) => Array.from({ length: 20 }, () => (r.g as any).t[id].radio.passes('up')).filter(Boolean).length);
    expect(radios()).toEqual(['locked', 'none']);
    expect(chances()).toEqual([20, 0]);
    expect(r.view('phone').sites).toMatchObject([{ id: 'primary', follows: 'sim', state: 'none' }]);

    expect(r.say({ type: 'station_assign', site: 'primary', target: 'phone' })).toBeNull();
    r.run(60);
    expect(radios()).toEqual(['none', 'locked']);
    expect(chances()).toEqual([0, 20]);
    expect(r.view('sim').sites).toMatchObject([{ id: 'primary', follows: 'phone' }]);
  });

  it('has one station: a change through one craft is there for the other', () => {
    const r = rig(); inConflict(r);
    expect(r.say({ type: 'station_switch', device: 'hpa', on: false, target: 'phone' })).toBeNull();
    r.run(2);
    expect((r.g as any).t.sim.radio.passes('up')).toBe(false);
    expect(r.view('sim').stationEquipment).toEqual(r.view('phone').stationEquipment);
  });

  it('records no missed contact at a dish that followed the other craft', () => {
    const r = rig(); const c = inConflict(r);
    r.run(Math.ceil((c.passes[1].losMs - r.utc('sim')) / 1000) + 60);
    expect(r.view('sim').contacts[0].predicted.losMs).toBe(c.passes[0].losMs);
    expect(r.view('phone').contacts).toHaveLength(0);
  });

  it('serves both at once with two sites', () => {
    const r = rig({ furtherSites: [{ id: 'white-sands', station: WHITE_SANDS_STATION }] }); both(r); r.timeTo(START);
    const west = { sim: new OrbitModel(KLSAT_TLE, WHITE_SANDS_STATION), phone: new OrbitModel(BEHIND, WHITE_SANDS_STATION) };
    let at = START + 600_000;
    const el = (m: OrbitModel) => m.look(at).elDeg;
    while (!(el(models.sim) > 10 && el(west.phone) > 10 && el(models.sim) < 50 && el(west.phone) < 50)) at += 10_000;
    r.timeTo(at - 90_000);
    expect(r.say({ type: 'station_assign', site: 'white-sands', target: 'phone' })).toBeNull();
    expect(r.say({ type: 'station_select', site: 'white-sands', target: 'phone' })).toBeNull();
    r.run(90);
    expect((['sim', 'phone'] as const).map((id) => r.view(id).radio.state)).toEqual(['locked', 'locked']);
  });

  it('refuses a position without authority and an unknown site', () => {
    const r = rig(); both(r);
    expect(r.say({ type: 'station_assign', site: 'primary', target: 'phone' }, 'PAYLOAD')).toMatch(/belongs to/);
    expect(r.say({ type: 'station_assign', site: 'nowhere', target: 'phone' })).toMatch(/no such ground site/);
    expect(r.say({ type: 'station_assign', site: 7, target: 'phone' })).toBe('bad arguments');
    expect(r.view('sim').sites[0].follows).toBe('sim');
  });

  it('compares nothing while the craft are at different mission times', () => {
    const r = rig(); both(r); r.timeTo(START);
    r.setClock('phone', START + 3600_000); r.report();
    expect(r.view('sim').dishPlan).toEqual({ isSameTime: false, conflicts: [] });
  });

  it('gives the dish back when the craft it follows has no modeled radio any more', () => {
    const r = rig(); both(r);
    r.connect('sim', false); r.report();
    expect(r.view('phone').radio.state).not.toBe('cable');
    expect((r.g as any).sites.follows(0)).toBe('phone');
  });

  it('keeps the assignment and the state of the station over a restart, whichever craft comes back first', () => {
    const r = rig(); inConflict(r);
    r.say({ type: 'station_assign', site: 'primary', target: 'phone' });
    r.say({ type: 'station_switch', device: 'hpa', on: false });
    r.run(30);
    const before = r.view('phone').stationEquipment; const clocks = { sim: r.utc('sim'), phone: r.utc('phone') };
    r.g.close();
    const n = rig({}, { dir: r.dir, realMs: r.realMs });
    expect(n.g.resumed).toBe(true);
    n.connect('sim'); n.setClock('sim', clocks.sim); n.report();
    expect((n.g as any).sites.follows(0)).toBe('sim');
    expect(n.view('sim').stationEquipment.transmit.amplifier).toEqual(before.transmit.amplifier);
    n.connect('phone'); n.setClock('phone', clocks.phone); n.run(30);
    expect(n.view('sim').sites[0].follows).toBe('phone');
    expect(n.view('phone').radio.state).toBe('locked');
  });
});

describe('the passes flown before', () => {
  it('stay for both craft when the time is set, with their contacts, and go with an upload', () => {
    const r = rig(); both(r); const first = r.g.passRecord('sim')!.passes[0];
    r.timeTo(first.startMs + 60_000); r.run(30); const contact = r.g.passRecord('sim')!.contacts![0]; expect(contact.predicted!.losMs).toBeGreaterThan(first.startMs);
    r.timeTo(first.endMs + 600_000); r.run(5);
    // More contacts than the recorder keeps.
    const { contacts } = (r.g as any).t.sim; let ms = first.endMs + 700_000;
    for (let i = 0; i < 60; i++, ms += 1_000_000) for (const at of [0, 400_000]) contacts.update({ nowMs: ms + at, runMs: ms + at, dishElevationDeg: 20, passes: [], signal: at ? null : { carrierDbm: -100, marginDb: 5 } });
    expect(contacts.records().some((c: any) => c.id === contact.id)).toBe(false);
    for (const id of ['sim', 'phone'] as const) expect(r.g.passRecords(id)).toHaveLength(2);
    const [flown] = r.g.passRecords('sim'); expect(flown.contacts).toHaveLength(1); expect(flown.contacts![0]).toMatchObject({ id: contact.id, open: false, predicted: contact.predicted });
    expect(r.g.sendSchedule('phone')).toBe(true); expect(r.g.passRecords('phone')).toHaveLength(1); expect(r.g.passRecords('sim')).toHaveLength(2);
    expect(r.say({ type: 'schedule_generate' }, 'FLIGHT', 'instructor')).toBeNull(); expect(r.say({ type: 'schedule_send' }, 'FLIGHT', 'instructor')).toBeNull();
    for (const id of ['sim', 'phone'] as const) expect(r.g.passRecords(id)).toHaveLength(1);
  });
});
