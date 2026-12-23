import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KLSAT_TLE, OrbitModel } from '@klgs/passes';
import { OPCODE, SequenceCounter, decode, encode } from '@klgs/mission-klsat/codec';
import type { Command, Packet } from '@klgs/mission-klsat/codec';
import { Ground } from '../src/ground';

const hello = JSON.parse(JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/protocol/hello-fixtures.json'), 'utf8')).find((f: any) => f.name === 'hello-sim-klsat-2').text);
const model = new OrbitModel(KLSAT_TLE);

function rig(radio = true, earlier?: { dir: string; utcMs: number }) {
  const dir = earlier?.dir ?? mkdtempSync(join(tmpdir(), 'klsat-rl-')); let t = earlier?.utcMs ?? Date.UTC(2026, 11, 19, 6);
  const g = new Ground({ sessionsDir: dir, schedulesDir: join(__dirname, '..', 'schedules'), port: 0, hosts: [], liveSchedule: true, ootkVersion: 'test', now: () => t });
  const sent: (string | Uint8Array)[] = []; const seq = new SequenceCounter();
  const link = { send: (d: any) => { sent.push(d); }, close: () => undefined };
  g.flightConnected('sim', link);
  const h = structuredClone(hello); if (!radio) delete h.craft.radio;
  g.flightText('sim', JSON.stringify(h));
  g.handleMessage('instructor', { type: 'link_mode', mode: 'MISSION' } as never);
  const text = (o: object) => g.flightText('sim', JSON.stringify(o));
  const snap = (role: 'operator' | 'instructor' = 'instructor') => g.snapshot(role, 0, 'FLIGHT');
  const info = () => snap().instructor!.schedule as any;
  /** The craft exactly where the ground predicts it (or `offsetS` behind), one antenna turned to the Earth. */
  const state = (utcMs: number, o: { bitRateBps?: number; transmitting?: boolean; linkMode?: string; offsetS?: number; side?: boolean } = {}) => {
    const e = model.sat.eci(new Date(utcMs - (o.offsetS ?? 0) * 1000))!; const r = [e.position.x, e.position.y, e.position.z]; const v = [e.velocity.x, e.velocity.y, e.velocity.z];
    const n = Math.hypot(...r); const [x, y, z] = r.map((c) => c / n); // turn body z onto the radial, or onto the poles of the orbit plane
    const q = o.side ? [0, 0, 0, 1] : [-y, x, 0, 1 + z].map((c) => c / Math.sqrt(2 + 2 * z));
    text({ type: 'sim_state', utcMs, rate: 1, linkMode: o.linkMode ?? 'MISSION', transmitting: o.transmitting ?? true, rKm: r, vKmS: v, q, downlinkBitRateBps: o.bitRateBps });
  };
  const att = () => { const p: Packet = { kind: 'attitude', seq: seq.next(3), utcMs: t, playback: false, q: [0, 0, 0, 1], source: 2, quality: 0, sampleAgeMs: 0 }; g.flightBinary('sim', encode(p)); };
  const hk = (contact = 1) => {
    const ch = { physical: null, simulated: 50, effective: 50, source: 2, policy: 1, quality: 0, sampleAgeMs: 0 };
    g.flightBinary('sim', encode({ kind: 'housekeeping', seq: seq.next(1), utcMs: t, playback: false, mode: 1, missionElapsedS: 10, contact, sun: 2, linkMode: 2, channels: Array(7).fill(ch), imageCount: 0, lastImageId: 0, captureState: 0, recorderDepth: 0, bootCount: 1 } as never));
  };
  const received = () => snap().interfaces.targets.find((x) => x.target === 'sim')!.packetsRx;
  const pass = () => { const c = info(); const p = c.currentMeta.passes[0]; return { aos: c.current.startUtcMs + p.aosS * 1000, mid: c.current.startUtcMs + ((p.aosS + p.losS) / 2) * 1000, los: c.current.startUtcMs + p.losS * 1000 }; };
  return { g, dir, now: () => t, sent, seq, text, snap, state, att, hk, received, pass, step: (ms: number) => { t += ms; }, commands: () => sent.filter((d): d is Uint8Array => typeof d !== 'string').map((d) => decode(d) as Command) };
}
const rigs: ReturnType<typeof rig>[] = []; const make = (radio?: boolean, earlier?: Parameters<typeof rig>[1]) => { const r = rig(radio, earlier); rigs.push(r); return r; };
afterAll(() => { for (const r of rigs) rmSync(r.dir, { recursive: true, force: true }); });

describe('the modeled radio link in a ground session', () => {
  it('delivers every frame in a pass and none below the horizon', () => {
    const r = make(); r.state(r.pass().mid); for (let i = 0; i < 20; i++) r.att();
    expect(r.received()).toBe(20); const v = r.snap().view!.radio!;
    expect(v.state).toBe('locked'); expect(v.dish!.elDeg).toBeGreaterThan(5); expect(v.marginDb!).toBeGreaterThan(10); expect(Math.abs(v.dopplerHz!)).toBeLessThan(60_000);
    r.state(r.pass().aos - 600_000); for (let i = 0; i < 20; i++) r.att();
    expect(r.received()).toBe(20); expect(r.snap().view!.radio).toMatchObject({ state: 'none', ebN0Db: null, dopplerHz: null });
    expect(r.snap().instructor!.link!.counts.down).toEqual({ arrived: 20, lost: 20 });
  });

  it('gives the symbol error rate for coded frames, and takes extra noise from outside', () => {
    const r = make(); const { mid, aos } = r.pass(); r.state(mid);
    const radio = (r.g as any).t.sim.radio, rate = (d: 'up' | 'down') => radio.symbolErrorRate(d) as number, margin = () => r.snap().instructor!.link!.now!.downMarginDb!;
    radio.framed = true;
    const clear = margin(), quiet = rate('down');
    expect(quiet).toBeLessThan(1e-3);
    r.g.linkInterference('sim', { upDb: 60, downDb: 10 });
    expect(margin()).toBeCloseTo(clear - 10, 5); expect(rate('down')).toBeGreaterThan(quiet); expect(rate('up')).toBeGreaterThan(0.01);
    r.g.linkInterference('sim', { downDb: 0 }); expect(margin()).toBeCloseTo(clear, 5); expect(rate('up')).toBeGreaterThan(0.01);
    r.state(aos - 600_000); expect(rate('down')).toBe(0.5); expect(rate('up')).toBe(0.5);
    r.state(mid, { linkMode: 'ENGINEERING' }); expect([radio.symbolErrorRate('down'), radio.symbolErrorRate('up')]).toEqual([null, null]);
  });

  it('Doppler goes from plus to minus over a pass', () => {
    const r = make(); const p = r.pass();
    r.state(p.aos + 30_000); expect(r.snap().view!.radio!.dopplerHz!).toBeGreaterThan(10_000);
    r.state(p.los - 30_000); expect(r.snap().view!.radio!.dopplerHz!).toBeLessThan(-10_000);
  });

  it('a craft that is late costs signal, because the dish points at the prediction', () => {
    const r = make(); const { mid } = r.pass();
    r.state(mid); const good = r.snap().instructor!.link!.now!; expect(good.pointingErrorDeg).toBeLessThan(0.05);
    r.state(mid, { offsetS: 3 }); const late = r.snap().instructor!.link!.now!;
    expect(late.pointingErrorDeg).toBeGreaterThan(0.5); expect(late.downMarginDb!).toBeLessThan(good.downMarginDb! - 0.4);
  });

  it('a stale orbit misses the craft: the dish follows the schedule while the craft is elsewhere', () => {
    const r = make(); const { mid } = r.pass();
    for (let i = 0; i < 20; i++) { r.state(mid + i * 1000, { offsetS: 60 }); r.att(); r.step(1000); }
    const now = r.snap().instructor!.link!.now!;
    expect(now.elDeg).toBeGreaterThan(0); expect(now.pointingErrorDeg).toBeGreaterThan(3); expect(now.downMarginDb!).toBeLessThan(-3);
    expect(r.received()).toBe(0); expect(r.snap().view!.radio!.state).toBe('none');
  });

  it('an eighth of the bit rate gives 9 dB more margin with the same carrier', () => {
    const r = make(); const { mid } = r.pass();
    r.state(mid); const high = r.snap().view!.radio!; r.state(mid, { bitRateBps: 125_000 }); const low = r.snap().view!.radio!;
    expect([high.bitRateBps, low.bitRateBps]).toEqual([1_000_000, 125_000]); expect(low.carrierDbm!).toBeCloseTo(high.carrierDbm!, 6);
    expect(low.marginDb! - high.marginDb!).toBeCloseTo(10 * Math.log10(8), 3);
    r.state(mid, { bitRateBps: 125_000, transmitting: false }); expect(r.snap().view!.radio!.bitRateBps).toBe(1_000_000);
  });

  it('no carrier while the craft does not transmit', () => {
    const r = make(); r.state(r.pass().mid, { transmitting: false }); expect(r.snap().view!.radio!.state).toBe('none');
  });

  it('is a cable in ENGINEERING mode and before the first state', () => {
    const r = make(); r.att(); expect(r.snap().view!.radio!.state).toBe('cable');
    r.state(r.pass().aos - 600_000, { linkMode: 'ENGINEERING' }); r.att(); expect(r.received()).toBe(2);
    expect(r.snap().instructor!.link).toEqual({ now: null, counts: { down: { arrived: 0, lost: 0 }, up: { arrived: 0, lost: 0 } } });
  });

  it('loses operator commands without a link, while instructor commands and their answers get through', () => {
    const r = make(); r.state(r.pass().mid); r.hk(); const n = r.commands().length;
    r.g.command('operator', { type: 'command', name: 'PING' } as never); expect(r.commands().length).toBe(n + 1);
    r.state(r.pass().aos - 600_000); // the craft is gone, the last housekeeping still fresh
    const lost = r.g.command('operator', { type: 'command', name: 'PING' } as never)!; expect(lost.stage).toBe('sent'); expect(r.commands().length).toBe(n + 1);
    const fault = r.g.command('instructor', { type: 'command', name: 'SET_FAULT', args: { fault: 1, active: 1 } } as never)!;
    expect(r.commands().at(-1)!.opcode).toBe(OPCODE.SET_FAULT);
    const answer = (commandId: number) => r.g.flightBinary('sim', encode({ kind: 'verification', seq: r.seq.next(9), utcMs: Date.UTC(2026, 11, 19, 6), playback: false, commandId, stage: 2, reason: 0, payload: { type: 'none' } } as never));
    answer(fault.commandId); answer(lost.commandId); const c = r.snap().instructor!.commands;
    expect(c.find((x) => x.commandId === fault.commandId)!.stage).toBe('completed'); expect(c.find((x) => x.commandId === lost.commandId)!.stage).toBe('sent');
  });

  it('keeps the simulator truth away from operators and out of the log', () => {
    const r = make(); r.state(r.pass().mid); const op = r.snap('operator');
    expect(op.instructor).toBeUndefined(); expect(JSON.stringify(op)).not.toMatch(/pointingError|offAxisDeg|sim_state|rKm/);
    expect(r.snap().instructor!.events.some((e) => JSON.stringify(e).includes('sim_state'))).toBe(false);
    r.text({ type: 'sim_state', utcMs: 1 }); expect(r.snap().instructor!.events[0].kind).toBe('bad_control');
  });

  it('confirms recorded frames it received, stores a repeat once and confirms it again', async () => {
    const r = make(); r.state(r.pass().mid);
    const ch = { physical: null, simulated: 50, effective: 50, source: 2, policy: 1, quality: 0, sampleAgeMs: 0 };
    const frame = (n: number, seq: number, playback = true) => encode({ kind: 'housekeeping', seq, utcMs: Date.UTC(2026, 11, 19, 5) + n * 1000, playback, mode: 1, missionElapsedS: n, contact: 0, sun: 2, linkMode: 2, channels: Array(7).fill(ch), imageCount: 0, lastImageId: 0, captureState: 0, recorderDepth: 0, bootCount: 1 } as never);
    const acks = () => r.sent.filter((d): d is string => typeof d === 'string').map((d) => JSON.parse(d)).filter((m) => m.type === 'playback_ack');
    const settle = () => new Promise((ok) => { setTimeout(ok, 160); });
    expect(r.sent.some((d) => typeof d === 'string' && JSON.parse(d).type === 'paired' && JSON.parse(d).playbackAck === true)).toBe(true);
    r.g.flightBinary('sim', frame(3, 10)); r.g.flightBinary('sim', frame(1, 11)); r.g.flightBinary('sim', frame(9, 12, false)); await settle();
    expect(acks()).toEqual([{ type: 'playback_ack', apid: 1, seqs: [10, 11] }]);
    r.g.flightBinary('sim', frame(3, 13)); r.g.flightBinary('sim', frame(2, 14)); await settle();
    expect(acks()[1].seqs).toEqual([13, 14]);
    expect(r.snap().view!.playback).toMatchObject({ count: 3, firstUtcMs: Date.UTC(2026, 11, 19, 5) + 1000, lastUtcMs: Date.UTC(2026, 11, 19, 5) + 3000 });
    r.state(r.pass().aos - 600_000); r.g.flightBinary('sim', frame(4, 15)); await settle(); // lost on the way: not stored, not confirmed
    expect(acks()).toHaveLength(2); expect(r.snap().view!.playback.count).toBe(3);
    r.state(r.pass().mid); r.g.flightBinary('sim', frame(5, 16)); r.state(r.pass().aos - 600_000); await settle(); // arrives, the confirmation does not
    expect(acks()).toHaveLength(2); expect(r.snap().view!.playback.count).toBe(4);
  });

  it('runs the receive chain on the link carrier and shows it', () => {
    const r = make(); r.state(r.pass().mid); r.att(); r.step(1000); r.snap(); r.step(1000);
    const { radio, receiveChain } = r.snap().view!;
    expect(receiveChain!.lnaInputDbm).toBeCloseTo(radio!.carrierDbm!, 6);
    // Sky, spillover, feed and LNB: well under the 150 K once assumed, and never under the feed and LNB alone (75.6 K).
    const systemK = receiveChain!.systemTemperatureK!;
    expect(systemK).toBeGreaterThan(80); expect(systemK).toBeLessThan(100);
    // The link and the chain use one temperature: Eb/N0 = C - 10 log10(k T) - 10 log10(bit rate).
    expect(radio!.ebN0Db!).toBeCloseTo(radio!.carrierDbm! - 30 + 228.5992 - 10 * Math.log10(systemK) - 10 * Math.log10(radio!.bitRateBps), 3);
    expect(receiveChain!.outputDbm).not.toBeNull();
  });

  it('receives no downlink frame while the LNB has no power', () => {
    const r = make(); r.state(r.pass().mid); r.att(); expect(r.received()).toBe(1);
    (r.g as any).t.sim.radio.station.frontEnd.lnb.setPower(false);
    r.step(1000); r.snap(); r.step(1000);
    for (let i = 0; i < 10; i++) r.att();
    expect(r.received()).toBe(1);
    expect(r.snap().view!.radio!.state).toBe('none');
    expect(r.snap().view!.receiveChain).toMatchObject({ lnb: { powered: false }, lnaInputDbm: null, outputDbm: null, systemTemperatureK: null });
  });

  it('sends no operator command while the amplifier is off, and sends again when it is on', () => {
    const r = make(); r.state(r.pass().mid); r.hk(); const { hpa } = (r.g as any).t.sim.radio.station.frontEnd;
    const ping = () => { r.step(1000); r.snap(); r.step(1000); r.hk(); const n = r.commands().length; r.g.command('operator', { type: 'command', name: 'PING' } as never); return r.commands().length - n; };
    expect(ping()).toBe(1);
    hpa.toggleOutput(); expect(ping()).toBe(0); expect(r.snap().instructor!.link!.now!.upMarginDb).toBeNull(); expect(r.snap().view!.radio!.state).toBe('locked');
    hpa.toggleOutput(); expect(ping()).toBe(1);
  });

  it('is not heard by a craft that listens far from the frequency sent', () => {
    const r = make(); r.state(r.pass().mid); r.att(); const { buc } = (r.g as any).t.sim.radio.station.frontEnd;
    buc.state.loFrequency = 1001; r.step(1000); r.snap(); r.step(1000);
    expect(r.snap().instructor!.link!.now!.upMarginDb).toBeNull();
  });

  it('changes nothing for a craft without a radio', () => {
    const r = make(false); r.state(r.pass().aos - 600_000); r.att(); expect(r.received()).toBe(1); expect(r.snap().view!.radio).toBeNull(); expect(r.snap().view!.receiveChain).toBeNull(); expect(r.snap().instructor!.link).toBeNull();
  });
});

describe('the station of a restarted server', () => {
  const file = (dir: string) => join(dir, 'current-run.json');
  /** A server that tracked for 20 s in the middle of a pass and stopped. */
  const stopped = () => {
    const r = make(); r.step(r.pass().mid - r.now());
    r.g.handleMessage('instructor', { type: 'schedule_send' } as never);
    for (let i = 0; i < 20; i++) { r.state(r.now()); r.g.radioTick(); r.step(1000); }
    r.state(r.now()); r.g.radioTick();
    r.g.close(); return r;
  };
  it('goes on with the dish and the receive chain where they were', () => {
    const first = stopped(); const before = first.snap().view!;
    const second = make(true, { dir: first.dir, utcMs: first.now() });
    expect(second.g.missionId).toBe(first.g.missionId);
    const parked = second.snap().view!;
    expect(parked.receiveChain).toEqual(before.receiveChain);
    second.state(second.now());
    expect(second.snap().view!.radio!.dish).toEqual(before.radio!.dish);
  });
  it('saves the station every minute, so a killed server loses no more', () => {
    const r = make(); r.state(r.now());
    const runMs = () => JSON.parse(readFileSync(file(r.dir), 'utf8')).stations.sim?.station.runMs;
    expect(runMs()).toBe(0);
    for (let i = 0; i < 61; i++) { r.step(1000); r.g.radioTick(); }
    expect(runMs()).toBe(60_000);
  });
  it.each([['without a station', undefined], ['with a damaged station', { sim: { station: {}, random: {} } }]])('loads a run file %s', (_name, stations) => {
    const first = stopped();
    const run = JSON.parse(readFileSync(file(first.dir), 'utf8'));
    writeFileSync(file(first.dir), JSON.stringify({ ...run, stations }));
    const second = make(true, { dir: first.dir, utcMs: first.now() });
    expect(second.g.missionId).toBe(first.g.missionId);
    second.state(second.now()); second.step(1000); second.state(second.now());
    expect(second.snap().view!.radio!.state).toBe('locked');
  });
});

describe('the contact record in a ground session', () => {
  /** Flies from below the horizon, 200 s before the AOS at the elevation mask, one housekeeping frame a second. */
  const fly = (r: ReturnType<typeof make>, toMs: number, frame: (utcMs: number) => boolean = () => true) => {
    for (; r.now() < toMs; r.step(1000)) { r.state(r.now()); if (frame(r.now())) r.hk(); r.g.radioTick(); }
  };
  it('counts what the ground received, missed, sent and got an answer to', () => {
    const r = make(); const { aos, mid, los } = r.pass(); r.step(aos - 200_000 - r.now());
    fly(r, mid);
    expect(r.snap('operator').view!.contacts).toHaveLength(1);
    const [open] = r.snap('operator').view!.contacts!;
    expect(open).toMatchObject({ open: true, interrupted: false, commands: { acknowledged: 0 } });
    // Five frames that the spacecraft numbered and nobody received.
    for (let i = 0; i < 5; i++) r.seq.next(1);
    const ping = r.g.command('operator', { type: 'command', name: 'PING' } as never)!;
    r.g.flightBinary('sim', encode({ kind: 'verification', seq: r.seq.next(9), utcMs: r.now(), playback: false, commandId: ping.commandId, stage: 2, reason: 0, payload: { type: 'none' } } as never));
    fly(r, los + 200_000);
    const { contacts } = r.snap('operator').view!; const [c] = contacts!;
    expect(contacts).toHaveLength(1);
    expect(c).toMatchObject({ id: open.id, open: false, interrupted: false, commands: { sent: open.commands.sent + 1, acknowledged: 1 } });
    // The frames lost below the horizon are for the instructor only.
    expect(c.downlinkFrames.lost).toBe(5);
    expect(r.snap().instructor!.link!.counts.down.lost).toBeGreaterThan(200);
    expect(c.downlinkFrames.received).toBeGreaterThan(300);
    // The signal is there from the horizon. The prediction starts at the elevation mask.
    const earlyMs = c.predicted!.aosMs - c.measured.aosMs!;
    expect(earlyMs).toBeGreaterThan(0); expect(earlyMs).toBeLessThan(120_000);
    expect(c.lockedS + c.weakS + c.noSignalS).toBeCloseTo((Math.max(c.measured.losMs!, c.predicted!.losMs) - Math.min(c.measured.aosMs!, c.predicted!.aosMs)) / 1000, -1);
  });
  it('keeps the record over a restart and marks the contact as interrupted', () => {
    const r = make(); const { aos, mid } = r.pass(); r.step(aos - 200_000 - r.now());
    r.g.handleMessage('instructor', { type: 'schedule_send' } as never);
    fly(r, mid);
    const [before] = r.snap().view!.contacts!; r.g.close();
    const second = make(true, { dir: r.dir, utcMs: r.now() + 20_000 });
    expect(second.snap().view!.contacts).toEqual([before]); expect(second.g.passRecord('sim')!.contacts).toEqual([before]);
    second.state(second.now()); second.g.radioTick();
    const [after] = second.snap().view!.contacts!;
    expect(after).toMatchObject({ id: before.id, open: true, interrupted: true, lockedS: before.lockedS });
  });
  it('gives only the contacts since the last upload with the passes', () => {
    const r = make(); const { aos, los } = r.pass(); r.step(aos - 200_000 - r.now());
    r.g.handleMessage('instructor', { type: 'schedule_send' } as never); fly(r, los + 200_000);
    expect(r.g.passRecord('sim')!.contacts).toMatchObject([{ id: 1, open: false }]);
    r.g.handleMessage('instructor', { type: 'schedule_send' } as never);
    expect(r.g.passRecord('sim')!.contacts).toEqual([]); expect(r.snap().view!.contacts).toHaveLength(1);
    r.g.close(); expect(make(true, { dir: r.dir, utcMs: r.now() }).g.passRecord('sim')!.contacts).toEqual([]);
  });
  it('is absent without a modeled radio', () => {
    expect(make(false).snap().view!.contacts).toBeUndefined();
  });
});

describe('the ground station under control', () => {
  type Message = Parameters<Ground['handleMessage']>[1];
  const tracking = () => { const r = make(); r.step(r.pass().mid - r.now()); r.state(r.now()); return r; };
  const fly = (r: ReturnType<typeof make>, seconds: number) => { for (let i = 0; i < seconds; i++) { r.step(1000); r.state(r.now()); r.g.radioTick(); } };
  const refusals = (r: ReturnType<typeof make>) => (r.g.snapshot('instructor', 0, 'FLIGHT').security ?? []).filter((e) => e.kind === 'authority_refused').map((e) => e.source);

  it('lets COMMS and FLIGHT operate the equipment, and nobody else without the instructor role', () => {
    const r = tracking(); const mute: Message = { type: 'station_switch', device: 'mute', on: true };
    for (const position of ['COMMS', 'FLIGHT'] as const) expect(r.g.handleMessage('operator', mute, position)).toBeNull();
    expect(refusals(r)).toEqual([]);
    expect(r.g.handleMessage('operator', mute, 'CYBER')).toContain('belongs to COMMS');
    expect(r.g.handleMessage('operator', { type: 'station_dish', mode: 'stow' }, 'WALL')).toBe('the wall display is read-only');
    expect(refusals(r).sort()).toEqual(['operator at CYBER', 'operator at WALL']);
    expect(r.snap('operator').view!.stationEquipment!.dish.mode).toBe('track');
    expect(r.g.handleMessage('instructor', { ...mute, on: false }, 'CYBER')).toBeNull();
  });

  it('keeps faults and rain for the instructor, and the truth out of the operator\'s view', () => {
    const r = tracking(); const fault: Message = { type: 'station_fault', fault: 'hpa', active: true };
    expect(r.g.handleMessage('operator', fault, 'FLIGHT')).toBe('instructor only');
    expect(r.g.handleMessage('operator', { type: 'station_rain', action: 'start' }, 'COMMS')).toBe('instructor only');
    expect(refusals(r)).toHaveLength(2);
    expect(r.g.handleMessage('instructor', fault)).toBeNull();
    expect(r.g.handleMessage('instructor', { type: 'station_rain', action: 'start', peakMmH: 80, durationS: 600 })).toBeNull();
    fly(r, 120);
    const truth = r.snap().instructor!.stationTruth!;
    expect(truth).toMatchObject({ faults: ['hpa'], rainPending: true }); expect(truth.rainRateMmH).toBeGreaterThan(60);
    const seen = r.snap('operator');
    expect(seen.instructor).toBeUndefined(); expect(JSON.stringify(seen.view)).not.toContain('rainPending');
    expect(seen.view!.stationEquipment!.transmit.amplifier).toMatchObject({ switchedOn: true, powered: false, outputDbm: null });
    expect(r.snap().instructor!.link!.now!.upMarginDb).toBeNull();
    expect(r.g.handleMessage('instructor', { type: 'station_rain', action: 'stop' })).toBeNull();
    fly(r, 160); expect(r.snap().instructor!.stationTruth!.rainRateMmH).toBe(0);
  });

  it('refuses what makes no sense', () => {
    const r = tracking();
    for (const m of [
      { type: 'station_switch', device: 'lnb', on: false }, { type: 'station_switch', device: 'buc', on: 'no' }, { type: 'station_dish', mode: 'up' },
      { type: 'station_fault', fault: 'roof', active: true }, { type: 'station_rain', action: 'start', peakMmH: -1 }, { type: 'station_rain', action: 'start', durationS: 0 },
      { type: 'station_rain', action: 'start', peakMmH: '50' },
    ]) expect(r.g.handleMessage('instructor', m as unknown as Message), JSON.stringify(m)).toBe('bad arguments');
    expect(r.g.handleMessage('instructor', { type: 'station_dish', mode: 'stow', target: 'phone' })).toBe('no modeled ground station for this target');
    const cable = make(false);
    expect(cable.g.handleMessage('instructor', { type: 'station_dish', mode: 'stow' })).toBe('no modeled ground station for this target');
    expect(cable.snap().view!.stationEquipment).toBeUndefined(); expect(cable.snap().instructor!.stationTruth).toBeUndefined();
  });

  it('stows the dish out of the pass and brings it back', () => {
    const r = tracking(); fly(r, 3); expect(r.snap().view!.radio!.state).toBe('locked');
    expect(r.g.handleMessage('operator', { type: 'station_dish', mode: 'stow' }, 'COMMS')).toBeNull();
    fly(r, 40); expect(r.snap().view!.radio!.dish!.elDeg).toBeCloseTo(90, 0);
    expect(r.g.handleMessage('operator', { type: 'station_dish', mode: 'track' }, 'COMMS')).toBeNull();
    fly(r, 60); expect(r.snap().view!.radio!.state).toBe('locked');
  });

  it('keeps a fault and a mute over a restart', () => {
    const first = tracking(); first.g.handleMessage('instructor', { type: 'schedule_send' });
    first.g.handleMessage('instructor', { type: 'station_fault', fault: 'mains', active: true });
    first.g.handleMessage('operator', { type: 'station_switch', device: 'mute', on: true }, 'COMMS'); first.g.close();
    const second = make(true, { dir: first.dir, utcMs: first.now() }); second.state(second.now());
    expect(second.snap().instructor!.stationTruth!.faults).toEqual(['mains']);
    expect(second.snap().view!.stationEquipment).toMatchObject({ transmit: { converter: { muted: true } }, power: { mainsAvailable: false, generator: 'starting' } });
  });
});
