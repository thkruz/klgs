import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { startServer } from '../src/app';
import type { RunningServer } from '../src/app';
import type { ClientMessage, Snapshot } from '@klgs/mission/api';
import { FakeFlight } from './fakeFlight';
import { OPCODE, encode } from '@klgs/mission-klsat/codec';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let srv: RunningServer;
let dir: string;
const flights: FakeFlight[] = [];
const sockets: WebSocket[] = [];

const state = async (role: 'operator' | 'instructor' = 'operator'): Promise<Snapshot> =>
  (await (await fetch(`http://127.0.0.1:${srv.port}/api/state?role=${role}`)).json()) as Snapshot;
async function waitFor<T>(fn: () => Promise<T | false | undefined> | T | false | undefined, what: string, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await sleep(40);
  }
}
function consoleWs(role: 'operator' | 'instructor') {
  const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/console?role=${role}`);
  sockets.push(ws);
  return { ws, send: (m: ClientMessage) => ws.send(JSON.stringify(m)), opened: new Promise<void>((ok) => ws.once('open', () => ok())) };
}
async function pair(target: 'phone' | 'sim', token = 'dev'): Promise<FakeFlight> {
  const f = new FakeFlight({ port: srv.port, token, target });
  flights.push(f);
  await f.connect();
  f.hello();
  await waitFor(() => f.messages.find((m) => m.type === 'paired'), 'paired');
  return f;
}
const cmdOf = (s: Snapshot, name: string) => s.view!.commands.find((c) => c.name === name);

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'klsat-ground-test-'));
  // A busy computer can hold this process for more than half a second; with a shorter limit the ground then refuses the next command.
  srv = await startServer({ port: 0, devToken: 'dev', sessionsDir: join(dir, 'sessions'), frameStaleMs: 2000, autoListMinMs: 300, broadcastMs: 100, quiet: true });
});
afterAll(async () => {
  for (const f of flights) try { f.close(); } catch { /* ignore */ }
  for (const w of sockets) try { w.close(); } catch { /* ignore */ }
  await srv.close();
  await sleep(200);
  rmSync(dir, { recursive: true, force: true });
});

describe('pairing', () => {
  it('refuses a bad token with close code 4001', async () => {
    const f = new FakeFlight({ port: srv.port, token: 'nope', target: 'sim' });
    await f.connect();
    await waitFor(() => f.closeCode !== null, 'close');
    expect(f.closeCode).toBe(4001);
  });
  it('shows a 6-character token valid 10 minutes that works once', async () => {
    const s = await state();
    expect(s.pairing.token).toMatch(/^[A-Z2-9]{6}$/);
    expect(s.pairing.expiresAtMs - s.nowMs).toBeGreaterThan(9 * 60_000);
    expect(s.pairing.expiresAtMs - s.nowMs).toBeLessThanOrEqual(10 * 60_000);
    const token = s.pairing.token;
    const a = new FakeFlight({ port: srv.port, token, target: 'sim' });
    flights.push(a);
    await a.connect(); a.hello();
    await waitFor(() => a.messages.find((m) => m.type === 'paired'), 'paired');
    a.close();
    const b = new FakeFlight({ port: srv.port, token, target: 'sim' });
    await b.connect();
    await waitFor(() => b.closeCode !== null, 'second use closed');
    expect(b.closeCode).toBe(4001);
    expect((await state()).pairing.token).not.toBe(token);
  });
  it('closes 4002 on a protocol mismatch', async () => {
    const f = new FakeFlight({ port: srv.port, token: 'dev', target: 'sim' });
    await f.connect(); f.hello(3);
    await waitFor(() => f.closeCode !== null, 'close');
    expect(f.closeCode).toBe(4002);
  });
});

describe('mission flow with a scripted sim target', () => {
  let sim: FakeFlight;
  const op = () => consoleWs('operator');
  /** The ground refuses a command when it has heard nothing for `frameStaleMs`, so the craft keeps sending until the test ends. */
  const stayInContact = async () => {
    const beacons = setInterval(() => sim.beacon(), 100);
    onTestFinished(() => clearInterval(beacons));
    await waitFor(async () => (await state()).view!.canCommand, 'contact');
  };
  it('pairs, selects SIM and shows the beacon with a SIM label', async () => {
    sim = await pair('sim');
    sim.beacon();
    const s = await waitFor(async () => { const x = await state(); return x.view?.mode ? x : false; }, 'first beacon');
    expect(s.selected).toBe('sim');
    expect(s.view!.sourceLabel).toBe('SIM');
    expect(s.view!.mode).toBe('SAFE');
    expect(s.view!.channels.find((c) => c.id === 'BATT_SOC')!.value).toBe(80);
    expect(s.view!.stale).toBe(false);
  });
  it('acknowledges SET_MODE once and a duplicate has no second effect', async () => {
    const c = op(); await c.opened;
    await stayInContact();
    c.send({ type: 'command', name: 'SET_MODE', mode: 1 });
    const rec = await waitFor(async () => { const r = cmdOf(await state(), 'SET_MODE'); return r?.stage === 'completed' ? r : false; }, 'completed');
    expect(sim.mode).toBe(1);
    expect(sim.effects.setMode).toBe(1);
    c.send({ type: 'resend', commandId: rec.commandId });
    const dup = await waitFor(async () => { const r = cmdOf(await state(), 'SET_MODE'); return r?.duplicate ? r : false; }, 'duplicate');
    expect(dup.reason).toBe('DUPLICATE');
    expect(sim.effects.setMode).toBe(1);
    expect(sim.received.filter((x) => x.commandId === rec.commandId).length).toBe(2);
    sim.beacon();
    await waitFor(async () => (await state()).view!.mode === 'NOMINAL', 'NOMINAL beacon');
  });
  it('tells the console why a resend was refused, and the operator nothing about instructor commands', async () => {
    const rec = cmdOf(await state(), 'SET_MODE')!;
    expect(srv.ground.handleMessage('operator', { type: 'resend', commandId: rec.commandId }, 'PAYLOAD')).toMatch(/^SET_MODE refused: \S/u);
    const fault = srv.ground.command('instructor', { type: 'fault', fault: 1, active: false })!;
    expect(srv.ground.handleMessage('operator', { type: 'resend', commandId: fault.commandId })).toBe('instructor only');
    expect(srv.ground.handleMessage('instructor', { type: 'resend', commandId: fault.commandId })).toBeNull();
  });
  it('has no mission elapsed time before a schedule exists, and builds the command timeline for every console', async () => {
    sim.met = -1; sim.beacon();
    const s0 = await waitFor(async () => { const x = await state(); return x.view!.metKind === 'none' ? x : false; }, 'no mission clock without a schedule');
    expect(s0.view!.metKind).toBe('none'); expect(s0.view!.clockS).toBeNull();
    expect(typeof s0.view!.serverNowMs).toBe('number');
    const row = s0.view!.timeline.find((r) => r.name === 'SET_MODE');
    expect(row).toBeDefined();
    expect(row!.sentBy).toBe('operator');
    expect(row!.chips.map((c) => c.stage)).toEqual(['SENT', 'ACCEPTED', 'COMPLETED']);
    expect(row!.chips.every((c, i, a) => i === 0 || c.t >= a[i - 1].t)).toBe(true);
    // identical for the instructor console
    const si = await state('instructor');
    expect(si.view!.timeline.find((r) => r.commandId === row!.commandId)).toEqual(row);
  });
  it('shows REJECTED with the craft reason in the timeline', async () => {
    const c = op(); await c.opened;
    await stayInContact();
    c.send({ type: 'command', name: 'SET_MODE', mode: 0, confirmed: true });
    await waitFor(async () => (await state()).view!.timeline.find((r) => r.name === 'SET_MODE' && r.args.mode === 0)?.final === 'COMPLETED', 'SAFE completed');
    c.send({ type: 'command', name: 'CAPTURE' });
    const rej = await waitFor(async () => (await state()).view!.timeline.find((r) => r.name === 'CAPTURE' && r.final === 'REJECTED'), 'capture rejected');
    expect(rej.chips.map((x) => x.stage)).toEqual(['SENT', 'ACCEPTED', 'REJECTED']);
    expect(rej.chips[2].reason).toBeTruthy();
    c.send({ type: 'command', name: 'SET_MODE', mode: 1 });
    await waitFor(async () => sim.mode === 1, 'NOMINAL again');
    sim.beacon();
    await waitFor(async () => (await state()).view!.mode === 'NOMINAL', 'NOMINAL beacon');
  });
  it('refuses a hazardous command sent without the typed confirmation, with the reason in the timeline', async () => {
    const c = op(); await c.opened;
    const before = sim.mode;
    c.send({ type: 'command', name: 'SET_MODE', mode: 2, engineeringIntervalS: 600 });
    const row = await waitFor(async () => (await state()).view!.timeline.find((r) => r.name === 'SET_MODE' && r.args.mode === 2), 'power save refused');
    expect(row.final).toBe('REFUSED');
    expect(row.chips[row.chips.length - 1].reason).toMatch(/typed confirmation/);
    await new Promise((r) => setTimeout(r, 300));
    expect(sim.mode).toBe(before);
  });
  it('raises the master caution from the limits engine, acknowledges it once per console role, and re-arms on a new violation', async () => {
    const c = consoleWs('instructor'); await c.opened;
    sim.soc = 10; sim.beacon();
    const s = await waitFor(async () => { const x = await state(); return x.view!.sys.master.items.some((i) => i.mnemonic === 'BATT_SOC') ? x : false; }, 'BATT_SOC violation');
    expect(s.view!.sys.master.unacked).toBe(s.view!.sys.master.count);
    expect(s.view!.channels.find((x) => x.id === 'BATT_SOC')!.band).toBe('red');
    c.send({ type: 'ack_caution' });
    const a = await waitFor(async () => { const x = await state(); return x.view!.sys.master.unacked === 0 ? x : false; }, 'acknowledged');
    expect(a.view!.sys.master.count).toBeGreaterThan(0); expect(a.view!.sys.master.ackedBy).toBe('instructor');
    expect(a.view!.sys.master.items.every((i) => i.acked)).toBe(true);
    expect(a.view!.sys.events.some((e) => /acknowledged by instructor/.test(e.text))).toBe(true);
    sim.soc = 80; sim.beacon();
    await waitFor(async () => !(await state()).view!.sys.master.items.some((i) => i.mnemonic === 'BATT_SOC'), 'cleared');
    sim.soc = 10; sim.beacon();
    const r = await waitFor(async () => { const x = await state(); return x.view!.sys.master.items.some((i) => i.mnemonic === 'BATT_SOC') ? x : false; }, 'violation again');
    expect(r.view!.sys.master.unacked).toBeGreaterThan(0);
    sim.soc = 80; sim.beacon();
    await waitFor(async () => !(await state()).view!.sys.master.items.some((i) => i.mnemonic === 'BATT_SOC'), 'cleared again');
  });
  it('hides physical, simulated and instructor data from the operator role', async () => {
    const op = JSON.stringify(await state('operator'));
    expect(op).not.toContain('"physical"');
    expect(op).not.toContain('"simulated"');
    expect(op).not.toContain('"policy"');
    expect(op).not.toContain('"packets"');
    const ins = (await state('instructor')).instructor!;
    expect(ins.channels[0]).toHaveProperty('physical');
    expect(ins.channels[0].policy).toBe('SIMULATED');
    expect(ins.packets.length).toBeGreaterThan(0);
  });
  it('goes STALE with frozen values and refuses commands during loss of signal', async () => {
    sim.contact = 0;
    sim.beacon(); // recorded, not sent
    await sleep(2300);
    const s = await state();
    expect(s.view!.stale).toBe(true);
    expect(s.view!.contact).toBe('NO SIGNAL');
    expect(s.view!.canCommand).toBe(false);
    const soc = s.view!.channels.find((c) => c.id === 'BATT_SOC')!;
    expect(soc.value).toBe(80); // frozen, never zeroed
    expect(soc.stale).toBe(true);
    expect(soc.ageMs).toBeGreaterThanOrEqual(2000);
    const before = sim.received.length;
    const c = op(); await c.opened;
    c.send({ type: 'command', name: 'PING' });
    const rec = await waitFor(async () => cmdOf(await state(), 'PING'), 'refused ping');
    expect(rec.stage).toBe('refused');
    expect(rec.reason).toMatch(/no contact/);
    await sleep(150);
    expect(sim.received.length).toBe(before);
    // loss of signal must not reveal modeled data to the operator role
    expect(JSON.stringify(s)).not.toContain('"simulated"');
  });
  it('captures on board during LOS and keeps playback apart from fresh frames on AOS', async () => {
    const id = sim.captureNow();
    for (let i = 0; i < 4; i++) sim.beacon();
    sim.acquire();
    await waitFor(async () => (await state()).view!.playback.count >= 5, 'playback frames');
    let s = await state();
    expect(s.view!.playback.count).toBe(5);
    expect(s.view!.history.filter((h) => h.playback).length).toBe(5);
    expect(s.view!.stale).toBe(true); // playback frames are not fresh
    // A frame is fresh for a short time only, so a slow poll could miss a single one.
    s = await waitFor(async () => { sim.beacon(); const x = await state(); return x.view!.stale ? false : x; }, 'fresh frame');
    expect(s.view!.playback.freshAfter).toBeGreaterThanOrEqual(1);
    expect(s.view!.contact).toBe('YES');
    expect(id).toBe(1);
  });
  it('retrieves an image only after length and CRC match', async () => {
    sim.mode = 1; sim.chunkSize = 4096;
    const c = op(); await c.opened;
    await stayInContact();
    c.send({ type: 'command', name: 'LIST_IMAGES' });
    await waitFor(async () => cmdOf(await state(), 'LIST_IMAGES')?.stage === 'completed', 'list');
    c.send({ type: 'command', name: 'GET_IMAGE', imageId: 1 });
    const s = await waitFor(async () => { const x = await state(); return x.view!.images.find((i) => i.status === 'ok') ? x : false; }, 'image ok');
    const img = s.view!.images[0];
    expect(img.length).toBe(9000);
    expect(img.crc32Hex).toBe(img.computedCrc32Hex);
    expect(img.chunksTotal).toBe(3);
    expect(img.url).toBe(`/api/image/sim/1/${img.crc32Hex}`);
    expect(s.view!.imageCatalog.find((e) => e.imageId === 1)).toMatchObject({ retrieved: true, onBoard: true, url: img.url });
    expect((await fetch(`http://127.0.0.1:${srv.port}/api/image/sim/1`)).status).toBe(200);
    const res = await fetch(`http://127.0.0.1:${srv.port}${img.url}`);
    expect(res.status).toBe(200);
    expect((await res.arrayBuffer()).byteLength).toBe(9000);
  });
  it('does not display an image whose CRC is wrong and can retry cleanly', async () => {
    const id = sim.captureNow();
    sim.corruptCrc = true;
    const c = op(); await c.opened;
    await stayInContact();
    c.send({ type: 'command', name: 'LIST_IMAGES' });
    await sleep(200);
    c.send({ type: 'command', name: 'GET_IMAGE', imageId: id });
    let s = await waitFor(async () => { const x = await state(); return x.view!.images.find((i) => i.imageId === id && i.status !== 'receiving') ? x : false; }, 'bad image');
    let img = s.view!.images.find((i) => i.imageId === id)!;
    expect(img.status).toBe('bad');
    expect(img.url).toBeNull();
    expect((await fetch(`http://127.0.0.1:${srv.port}/api/image/sim/${id}`)).status).toBe(404);
    sim.corruptCrc = false;
    sim.dropChunks.add(1);
    c.send({ type: 'command', name: 'GET_IMAGE', imageId: id });
    s = await waitFor(async () => { const x = await state(); return x.view!.images.find((i) => i.imageId === id)?.status === 'incomplete' ? x : false; }, 'incomplete');
    sim.dropChunks.clear();
    c.send({ type: 'command', name: 'GET_IMAGE', imageId: id });
    s = await waitFor(async () => { const x = await state(); return x.view!.images.find((i) => i.imageId === id)?.status === 'ok' ? x : false; }, 'ok after retry');
    img = s.view!.images.find((i) => i.imageId === id)!;
    expect(img.url).toBe(`/api/image/sim/${id}/${img.crc32Hex}`);
  });
  it('asks again only for the missing chunks, and ends a transfer that went silent', async () => {
    const id = sim.captureNow();
    const c = op(); await c.opened;
    await stayInContact();
    const image = async (status: string, ms?: number) => waitFor(async () => (await state()).view!.images.find((i) => i.imageId === id && i.status === status), status, ms);
    const asked = () => sim.received.filter((r) => r.opcode === OPCODE.GET_IMAGE && r.imageId === id);
    const get = () => c.send({ type: 'command', name: 'GET_IMAGE', imageId: id });
    sim.dropChunks.add(1);
    get();
    expect((await image('incomplete'))!.chunksHave).toBe(2);
    // A craft that does not announce ranges gets the plain command.
    get();
    await waitFor(async () => asked().length === 2, 'second request');
    expect(asked()[1].imageRanges).toBeUndefined();
    await image('incomplete');
    sim.imageRanges = true; sim.hello(); await sleep(100);
    sim.dropImageEnd = true;
    get();
    await waitFor(async () => asked().length === 3, 'third request');
    expect(asked()[2].imageRanges).toEqual([[1, 1]]);
    expect((await image('receiving'))!.chunksHave).toBe(2);
    await image('incomplete', 8000);
    sim.dropChunks.clear(); sim.dropImageEnd = false;
    get();
    const ok = await image('ok');
    expect(asked()[3].imageRanges).toEqual([[1, 1]]);
    expect(ok!.crc32Hex).toBe(ok!.computedCrc32Hex);
    sim.imageRanges = false; sim.hello(); await sleep(100);
  }, 15_000);
  it('lets only the instructor role set and clear an override', async () => {
    const o = op(); await o.opened;
    o.send({ type: 'override', channel: 0, value: 12, durationS: 60 });
    const i = consoleWs('instructor'); await i.opened;
    const notice = new Promise<any>((ok) => o.ws.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.type === 'notice') ok(m); }));
    o.send({ type: 'override', channel: 0, value: 12, durationS: 60 });
    expect((await notice).text).toMatch(/instructor only/);
    const sent = async () => { const t = (await state()).interfaces.targets.find((x) => x.target === 'sim')!; return [t.commandsTx, t.bytesTx]; };
    const before = await sent();
    i.send({ type: 'override', channel: 0, value: 12, durationS: 60 });
    const rec = await waitFor(async () => (await state('instructor')).instructor!.commands.find((c) => c.name === 'SET_OVERRIDE' && c.stage === 'completed'), 'override completed');
    expect(rec.channel).toBe('instructor');
    expect((await state('instructor')).instructor!.channels[0].override?.value).toBe(12);
    // the operator command log never lists instructor commands
    expect((await state()).view!.commands.some((c) => c.name === 'SET_OVERRIDE')).toBe(false);
    i.send({ type: 'clear_override', channel: 0 });
    await waitFor(async () => (await state('instructor')).instructor!.channels[0].override === null, 'override cleared');
    // nor do the link counters, which every console shows, count them
    expect(await sent()).toEqual(before);
  });
  it('sends the pointing command for an operator and refuses a target that does not exist', async () => {
    const o = op(); await o.opened;
    sim.beacon(); await sleep(60); // contact is refused once the last frame is too old
    o.send({ type: 'command', name: 'SET_POINTING', pointing: 2 }); o.send({ type: 'command', name: 'SET_POINTING', pointing: 7 as 2 });
    const recs = () => state().then((x) => x.view!.commands.filter((c) => c.name === 'SET_POINTING'));
    await waitFor(async () => (await recs()).some((c) => c.stage === 'completed'), 'pointing completed');
    expect((await recs()).map((c) => [c.stage, c.args.pointing]).sort()).toEqual([['completed', 2], ['refused', 7]]);
    expect(sim.received.filter((c) => c.opcode === OPCODE.SET_POINTING).map((c) => c.pointing)).toEqual([2]);
  });
  it('sends the equipment command to the position that may use it, and refuses a setting that does not exist', async () => {
    const o = op(); await o.opened;
    sim.beacon(); await sleep(60);
    o.send({ type: 'command', name: 'SET_EQUIPMENT', item: 3, setting: 1 }); o.send({ type: 'command', name: 'SET_EQUIPMENT', item: 3, setting: 3 });
    const recs = () => state().then((x) => x.view!.commands.filter((c) => c.name === 'SET_EQUIPMENT'));
    await waitFor(async () => (await recs()).some((c) => c.stage === 'completed'), 'equipment completed');
    expect((await recs()).map((c) => [c.stage, c.args.item, c.args.setting]).sort()).toEqual([['completed', 3, 1], ['refused', 3, 3]]);
    expect(sim.received.filter((c) => c.opcode === OPCODE.SET_EQUIPMENT).map((c) => [c.item, c.setting])).toEqual([[3, 1]]);
  });
  it('lets only the instructor break the hardware, and shows the operator nothing of it', async () => {
    const o = op(); await o.opened;
    const notice = new Promise<any>((ok) => o.ws.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.type === 'notice') ok(m); }));
    o.send({ type: 'fault', fault: 2, active: true });
    expect((await notice).text).toMatch(/instructor only/);
    const i = consoleWs('instructor'); await i.opened;
    i.send({ type: 'fault', fault: 2, active: true }); i.send({ type: 'fault', fault: 99, active: true });
    await waitFor(async () => (await state('instructor')).instructor!.faults.includes(2), 'fault confirmed');
    expect((await state('instructor')).instructor!.faults).toEqual([2]);
    expect(JSON.stringify(await state())).not.toContain('SET_FAULT');
    i.send({ type: 'fault', fault: 2, active: false });
    await waitFor(async () => (await state('instructor')).instructor!.faults.length === 0, 'fault repaired');
  });
  it('shows the GPS block, withholds real coordinates until the instructor switches them on, and refuses the operator', async () => {
    const o = op(); await o.opened;
    sim.sendGps();
    let s = await waitFor(async () => { const x = await state(); return x.view!.gps.sim ? x : false; }, 'gps packet');
    expect(s.view!.gps.receiverSimulated).toBe(false);
    expect(s.view!.gps.sim!.latDeg).toBeCloseTo(10.5);
    expect(s.view!.gps.real).toBeNull(); expect(s.view!.gps.realSent).toBe(false);
    expect(s.view!.subsystems.GPS.find((r) => r.label === 'Real coordinates')!.value).toBe('NOT SENT');
    const notice = new Promise<any>((ok) => o.ws.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.type === 'notice') ok(m); }));
    o.send({ type: 'command', name: 'SET_GPS', gpsReceiver: true, gpsReal: true });
    expect((await notice).text).toMatch(/instructor only/);
    const i = consoleWs('instructor'); await i.opened;
    i.send({ type: 'command', name: 'SET_GPS', gpsReceiver: true, gpsReal: true });
    await waitFor(async () => (await state('instructor')).instructor!.commands.find((c) => c.name === 'SET_GPS' && c.stage === 'completed'), 'SET_GPS completed');
    expect((await state()).view!.commands.some((c) => c.name === 'SET_GPS')).toBe(false);
    sim.sendGps();
    s = await waitFor(async () => { const x = await state(); return x.view!.gps.real ? x : false; }, 'real coordinates');
    expect(s.view!.gps.realSent).toBe(true); expect(s.view!.gps.real!.latDeg).toBeCloseTo(1.25);
    // the row text and packet summary never carry coordinates
    expect(JSON.stringify(s.view!.subsystems.GPS)).not.toMatch(/1\.25|2\.5/);
    sim.gpsReal = false; sim.sendGps();
    await waitFor(async () => (await state()).view!.gps.real === null, 'real coordinates gone');
  });
  it('sends the Systems rows, limit state, trend and event log in the view', async () => {
    sim.beacon(); sim.netPos = true; sim.gpsReal = false; sim.gpsNoFix = false; sim.sendGps();
    const s = await waitFor(async () => { const x = await state(); return x.view!.sys.rows.WIFI_ACC?.v === 25 ? x : false; }, 'Wi-Fi accuracy row');
    const sys = s.view!.sys;
    expect(sys.rows.WIFI_ACC.state).toBe('nominal');
    expect(sys.rows.WIFI_ACC.lim).toMatchObject({ yellowHigh: 150, redHigh: 500 });
    expect(sys.rows.WIFI_ACC.trend.length).toBe(60);
    expect(sys.rows.WIFI_ACC.min).toBe(25);
    expect(sys.rows.GPS_SATS).toBeDefined();
    expect(sys.events.filter((e) => !/_OVERRIDE|SET_FAULT|SET_GPS/i.test(e.text)).length).toBeLessThanOrEqual(12);
    expect(sys.events.length).toBeGreaterThan(0);
    expect(sys.events.every((e) => e.text.length > 0 && e.t > 0)).toBe(true);
    for (let i = 1; i < sys.events.length; i++) expect(sys.events[i - 1].t).toBeGreaterThanOrEqual(sys.events[i].t);
    expect(sys.master.count).toBe(sys.master.items.length);
    sim.netPos = false; sim.sendGps();
  });
  it('keeps the Wi-Fi position apart from the GPS receiver position', async () => {
    sim.beacon(); sim.netPos = true; sim.gpsReal = false; sim.gpsNoFix = false; sim.sendGps();
    let s = await waitFor(async () => { const x = await state(); return x.view!.gps.network.state === 2 ? x : false; }, 'network block');
    expect(s.view!.gps.network.stateText).toBe('POSITION');
    expect(s.view!.gps.network.accM).toBe(25); expect(s.view!.gps.network.ageS).toBe(7);
    expect(s.view!.gps.network.position).toBeNull(); expect(s.view!.gps.real).toBeNull();
    sim.gpsReal = true; sim.gpsNoFix = true; sim.sendGps();
    s = await waitFor(async () => { const x = await state(); return x.view!.gps.network.position ? x : false; }, 'network coordinates');
    expect(s.view!.gps.network.position!.latDeg).toBeCloseTo(0.5);
    expect(s.view!.gps.receiverText).toBe('NO_FIX'); expect(s.view!.gps.real).toBeNull();   // never filled from the network position
    expect(s.view!.subsystems.GPS.find((r) => r.label === 'Wi-Fi position')!.value).toBe('POSITION');
    sim.netPos = false; sim.gpsReal = false; sim.gpsNoFix = false; sim.sendGps();
    s = await waitFor(async () => { const x = await state(); return x.view!.gps.network.state === null ? x : false; }, 'older packet without the block');
    expect(s.view!.gps.network.position).toBeNull();
  });
  it('sends the schedule, records the ack and exports evidence', async () => {
    const i = consoleWs('instructor'); await i.opened;
    i.send({ type: 'schedule_send' });
    const sched = await waitFor(() => sim.messages.find((m) => m.type === 'schedule'), 'schedule');
    expect(sched.missionId).toBe(srv.ground.missionId);
    expect(sched.events.some((e: any) => e.kind === 'CAPTURE')).toBe(true);
    sim.ws.send(JSON.stringify({ type: 'schedule_ack', missionId: sched.missionId }));
    await waitFor(async () => (await state('instructor')).instructor!.scheduleAck?.ackAtMs, 'ack');
    i.send({ type: 'export_evidence' });
    const exp = await waitFor(async () => (await state('instructor')).instructor!.lastExport, 'export') as string;
    for (const f of ['packets.jsonl', 'events.jsonl', 'mission.json', 'summary.json']) expect(existsSync(join(exp!, f))).toBe(true);
    expect(readdirSync(join(exp!, 'images', 'sim')).length).toBeGreaterThanOrEqual(1);
    const lines = readFileSync(join(exp!, 'packets.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines[0]).toHaveProperty('hex');
    expect(lines[0]).toHaveProperty('t');
    expect(new Set(lines.map((l) => l.target))).toEqual(new Set(['sim']));
  });
});

describe('source label isolation', () => {
  it('never shows one target data under the other label', async () => {
    const phone = new FakeFlight({ port: srv.port, token: 'dev', target: 'phone', soc: 42 });
    flights.push(phone);
    await phone.connect(); phone.hello();
    await waitFor(() => phone.messages.find((m) => m.type === 'paired'), 'phone paired');
    phone.mode = 0; phone.beacon();
    const c = consoleWs('operator'); await c.opened;
    c.send({ type: 'select', target: 'phone' });
    let s = await waitFor(async () => { const x = await state(); return x.view?.target === 'phone' && x.view.channels[0].value === 42 ? x : false; }, 'phone view');
    expect(s.view!.sourceLabel).toBe('PHONE');
    expect(s.view!.mode).toBe('SAFE');
    expect(s.view!.images.length).toBe(0);
    expect(s.view!.commands.filter((c) => !c.auto).length).toBe(0); // the ground's own automatic list refresh may be there
    expect(s.view!.playback.count).toBe(0);
    expect(s.targets.sim.connected).toBe(true);
    expect(s.targets.phone.connected).toBe(true);
    c.send({ type: 'select', target: 'sim' });
    s = await waitFor(async () => { const x = await state(); return x.view?.target === 'sim' ? x : false; }, 'sim view');
    expect(s.view!.sourceLabel).toBe('SIM');
    expect(s.view!.channels[0].value).toBe(80);
    expect(s.view!.mode).toBe('NOMINAL');
    // commands go only to the selected target
    const simBefore = (flights[flights.length - 1] === phone ? phone : phone).received.length;
    c.send({ type: 'select', target: 'phone' });
    await waitFor(async () => (await state()).view?.target === 'phone', 'phone selected');
    phone.contact = 1;
    const beacons = setInterval(() => phone.beacon(), 100);
    onTestFinished(() => clearInterval(beacons));
    await waitFor(async () => (await state()).view!.canCommand, 'phone in contact');
    c.send({ type: 'command', name: 'PING' });
    await waitFor(() => phone.received.length > simBefore, 'phone got ping');
  });
});

describe('network binding', () => {
  const lan = Object.values(networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
  it('refuses the console from a non-loopback address but allows /flight', async () => {
    if (!lan) return; // no network interface to test with
    const res = await fetch(`http://${lan}:${srv.port}/`, { headers: { host: `${lan}:${srv.port}` } });
    expect(res.status).toBe(403);
    const api = await fetch(`http://${lan}:${srv.port}/api/state`);
    expect(api.status).toBe(403);
    const rejected = await new Promise<boolean>((ok) => {
      const ws = new WebSocket(`ws://${lan}:${srv.port}/console?role=instructor`);
      ws.once('error', () => ok(true));
      ws.once('open', () => { ws.close(); ok(false); });
    });
    expect(rejected).toBe(true);
    const f = new FakeFlight({ port: srv.port, token: 'wrong', target: 'sim', host: lan });
    await f.connect();
    await waitFor(() => f.closeCode !== null, 'flight reachable from LAN');
    expect(f.closeCode).toBe(4001);
  });
  it('serves /assets and /profiles from the repo root and 404s when absent', async () => {
    expect((await fetch(`http://127.0.0.1:${srv.port}/profiles/nothing.json`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${srv.port}/assets/../package.json`)).status).toBe(404);
  });
});

describe('automatic list refresh', () => {
  let a: FakeFlight;
  const lists = (s: Snapshot) => s.view!.commands.filter((c) => c.name === 'LIST_IMAGES');
  it('lists on its own after link, marks the command automatic, and ignores housekeeping that agrees', async () => {
    const sel = consoleWs('operator'); await sel.opened;
    a = new FakeFlight({ port: srv.port, token: 'dev', target: 'phone' });
    flights.push(a); await a.connect(); a.hello();
    await waitFor(() => a.messages.find((m) => m.type === 'paired'), 'paired');
    sel.send({ type: 'select', target: 'phone' } as ClientMessage);
    a.beacon();
    const s = await waitFor(async () => { const x = await (await fetch(`http://127.0.0.1:${srv.port}/api/state?role=operator&target=phone`)).json() as Snapshot; return x.view?.target === 'phone' && lists(x).length ? x : false; }, 'auto list');
    expect(lists(s)[0].auto).toBe(true);
    await waitFor(async () => lists(await phoneState())[0].stage === 'completed', 'list done');
    for (let i = 0; i < 5; i++) { a.beacon(); await sleep(60); }
    expect(lists(await phoneState()).length).toBe(1);
    expect((await phoneState()).view!.imageListStatus).toBe('current');
  });
  it('sends exactly one refresh for a new on-board image', async () => {
    a.captureNow();
    for (let i = 0; i < 6; i++) { a.beacon(); await sleep(80); }
    await waitFor(async () => lists(await phoneState()).length === 2, 'second list');
    for (let i = 0; i < 4; i++) { a.beacon(); await sleep(60); }
    const s = await phoneState();
    expect(lists(s).length).toBe(2);
    expect(s.view!.imageCatalog.length).toBe(1);
    expect(s.view!.imageListStatus).toBe('current');
  });
  it('waits for contact in MISSION mode and refreshes once after reacquisition', async () => {
    a.contact = 0; a.captureNow();
    for (let i = 0; i < 3; i++) { a.beacon(); await sleep(60); }
    await sleep(500);
    for (let i = 0; i < 3; i++) { a.beacon(); await sleep(60); }
    expect(lists(await phoneState()).length).toBe(2);
    a.acquire();
    for (let i = 0; i < 6; i++) { a.beacon(); await sleep(80); }
    await waitFor(async () => lists(await phoneState()).length === 3, 'refresh after reacquisition');
    for (let i = 0; i < 4; i++) { a.beacon(); await sleep(60); }
    expect(lists(await phoneState()).length).toBe(3);
    expect((await phoneState()).view!.imageCatalog.length).toBe(2);
  });
});
async function phoneState(): Promise<Snapshot> {
  return (await (await fetch(`http://127.0.0.1:${srv.port}/api/state?role=operator&target=phone`)).json()) as Snapshot;
}

describe('a console that asks for a position', () => {
  const at = (pos: string) => `127.0.0.1:${srv.port}/${pos}`;
  it('is refused when there is no such position', async () => {
    expect((await fetch(`http://${at('api/state?pos=chief')}`)).status).toBe(400);
    const ws = new WebSocket(`ws://${at('console?role=operator&pos=chief')}`); sockets.push(ws);
    expect(await new Promise((ok) => { ws.once('error', (e) => ok(e.message)); ws.once('open', () => ok('open')); })).toMatch(/400/);
  });
  it('keeps its position when it asks for one that does not exist', async () => {
    const ws = new WebSocket(`ws://${at('console?role=operator&pos=analysis')}`); sockets.push(ws);
    const seen: any[] = []; ws.on('message', (d) => seen.push(JSON.parse(d.toString())));
    await waitFor(() => seen.some((m) => m.position === 'ANALYSIS'), 'analysis console');
    ws.send(JSON.stringify({ type: 'set_position', position: 'chief' })); ws.send(JSON.stringify({ type: 'set_position' }));
    await waitFor(() => seen.filter((m) => m.type === 'notice' && /no such position/.test(m.text)).length === 2, 'both refused');
    expect(seen.filter((m) => m.type === 'state').at(-1).position).toBe('ANALYSIS');
    ws.send(JSON.stringify({ type: 'set_position', position: 'CYBER' }));
    await waitFor(() => seen.some((m) => m.position === 'CYBER'), 'cyber on the same socket');
  });
});

describe('a spacecraft that connects again', () => {
  it('gets no command until it reports contact on the new connection', async () => {
    const pings = async () => (await state()).view!.commands.filter((c) => c.name === 'PING').map((c) => c.stage);
    const o = consoleWs('operator'); await o.opened; o.send({ type: 'select', target: 'sim' });
    const old = await pair('sim'); old.beacon();
    await waitFor(async () => (await state()).view!.canCommand, 'contact on the first connection');
    const before = (await pings()).length;
    old.beacon(); const again = await pair('sim'); // well inside the time a frame stays fresh
    o.send({ type: 'command', name: 'PING' });
    await waitFor(async () => (await pings()).length === before + 1, 'first ping recorded');
    expect((await state()).view!.commands.find((c) => c.name === 'PING')).toMatchObject({ stage: 'refused', reason: expect.stringMatching(/no contact/) });
    expect(again.received).toEqual([]);
    again.beacon(); await sleep(60);
    o.send({ type: 'command', name: 'PING' });
    await waitFor(() => again.received.some((c) => c.opcode === OPCODE.PING), 'ping after the new report');
  });
});

describe('the security log', () => {
  const log = async (pos: string) => (await (await fetch(`http://127.0.0.1:${srv.port}/api/state?role=operator&pos=${pos}`)).json() as Snapshot).security;
  const kinds = async () => (await log('cyber'))!.map((e) => e.kind);
  it('shows a wrong token, a second spacecraft on the link and an answer to a foreign command, and only to those who watch', async () => {
    const bad = new FakeFlight({ port: srv.port, token: 'WRONG1', target: 'sim' }); flights.push(bad); await bad.connect().catch(() => undefined);
    await waitFor(async () => (await kinds()).includes('link_refused'), 'refused link');
    expect(JSON.stringify(await log('cyber'))).not.toContain('WRONG1');
    await pair('sim'); const seen = (await log('cyber'))!.filter((e) => e.kind === 'link_replaced').reduce((n, e) => n + e.count, 0);
    await pair('sim');
    await waitFor(async () => (await log('cyber'))!.filter((e) => e.kind === 'link_replaced').reduce((n, e) => n + e.count, 0) === seen + 1, 'takeover');
    srv.ground.flightBinary('sim', encode({ kind: 'verification', seq: 1, utcMs: Date.now(), commandId: 4242, stage: 2, reason: 0, payload: { type: 'none' } } as any));
    expect((await log('flight'))!.find((e) => e.kind === 'unknown_command')!.text).toMatch(/command 4242/u);
    for (const p of ['eps', 'analysis', 'wall']) expect(await log(p)).toBeUndefined();
  });
  it('shows an operator who tries an instructor action', async () => {
    srv.ground.handleMessage('operator', { type: 'link_mode', mode: 'ENGINEERING' }, 'PAYLOAD');
    expect((await log('cyber'))![0]).toMatchObject({ kind: 'authority_refused', source: 'operator at PAYLOAD' });
  });
});
