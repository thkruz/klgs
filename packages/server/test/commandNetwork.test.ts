import { afterAll, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPCODE, OPCODE_NAMES, SequenceCounter, decode, encode } from '@klgs/mission-klsat/codec';
import type { Command } from '@klgs/mission-klsat/codec';
import type { CommandMessage, ConsolePosition, Role } from '@klgs/mission/api';
import { Ground } from '../src/ground';
import { startServer } from '../src/app';
import { CommandNetwork, commandNetwork } from '../src/commandNetwork';
import type { NetworkExtras } from '../src/commandNetwork';

const hello = JSON.parse(JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/protocol/hello-fixtures.json'), 'utf8')).find((f: { name: string }) => f.name === 'hello-sim-klsat-2').text);
delete hello.craft.radio; // no modeled radio link: every frame arrives
const dirs: string[] = [];
const folder = () => { const d = mkdtempSync(join(tmpdir(), 'klgs-network-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const schedulesDir = join(__dirname, '..', 'schedules'), START = Date.UTC(2026, 11, 19, 6);
const PING: CommandMessage = { type: 'command', name: 'PING' }, SAFE: CommandMessage = { type: 'command', name: 'SET_MODE', mode: 0, confirmed: true };

function rig(network: boolean, mode = 1, networkExtras?: NetworkExtras) {
  const dir = folder(); let t = START;
  const g = new Ground({ sessionsDir: dir, schedulesDir, port: 0, hosts: [], liveSchedule: true, ootkVersion: 'test', now: () => t, network: network ? commandNetwork(networkExtras) : undefined });
  const sent: Command[] = [], seq = new SequenceCounter();
  const texts: string[] = [];
  const newLink = () => ({ send: (d: unknown) => { if (typeof d === 'string') texts.push(d); else { const c = decode(d as Uint8Array) as Command; sent.push(c); texts.push(OPCODE_NAMES[c.opcode]!); } }, close: () => undefined });
  const link = newLink();
  g.flightConnected('sim', link); g.flightText('sim', JSON.stringify(hello));
  const ch = { physical: null, simulated: 50, effective: 50, source: 2, policy: 1, quality: 0, sampleAgeMs: 0 };
  const hk = () => g.flightBinary('sim', encode({ utcMs: t, playback: false, kind: 'housekeeping', seq: seq.next(1), mode, missionElapsedS: 10, contact: 1, sun: 2, linkMode: 1, channels: Array(7).fill(ch), imageCount: 0, lastImageId: 0, commandsAccepted: 0, commandsRejected: 0 } as never));
  hk();
  return {
    g, link, newLink, texts, say: (m: CommandMessage, position: ConsolePosition = 'FLIGHT', role: Role = 'operator') => g.handleMessage(role, m, position),
    ops: () => sent.map((c) => c.opcode).filter((o) => o !== OPCODE.LIST_IMAGES), sent,
    /** Runs the timer of the server, four times a second. */
    run: (ms: number) => { for (let i = 0; i < ms; i += 250) { t += 250; if (i % 1000 === 0) hk(); g.networkTick(); } },
    setClock: (ms: number) => { t += ms; },
    bundles: () => readFileSync(join(dir, g.missionId, 'bundles.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
    events: () => readFileSync(join(dir, g.missionId, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
    hasLog: () => existsSync(join(dir, g.missionId, 'bundles.jsonl')),
  };
}

describe('commands through the simulated ground network', () => {
  it('goes straight up and shows no network when the option is off', () => {
    const r = rig(false); expect(r.say(PING)).toBeNull(); expect(r.ops()).toEqual([OPCODE.PING]);
    expect(r.g.snapshot('instructor', 0, 'FLIGHT')).not.toHaveProperty('network'); expect(r.hasLog()).toBe(false);
  });
  it('carries commands in order, signed, over both hops, within a second', () => {
    const r = rig(true); expect(r.say(PING)).toBeNull(); expect(r.say(SAFE)).toBeNull(); expect(r.ops()).toEqual([]);
    r.run(1000); expect(r.ops()).toEqual([OPCODE.PING, OPCODE.SET_MODE]);
    const steps = r.bundles().filter((b) => b.action === 'delivered' || b.action === 'forwarded');
    expect(new Set(steps.map((b) => `${b.machine} ${b.action} ${b.over ?? ''}`))).toEqual(new Set(['ops forwarded tcpcl', 'gateway forwarded ltp', 'uplink delivered ']));
    expect(steps.filter((b) => b.action === 'delivered').every((b) => b.bundle.integrity === 'valid')).toBe(true);
  });
  it('drops a command that is too old when the line comes back, and carries the next one', () => {
    const r = rig(true); r.run(1000); r.g.network!.setLine(false); r.say(PING); r.run(25_000); r.g.network!.setLine(true); r.run(60_000);
    expect(r.ops()).toEqual([]); expect(r.events().find((e) => e.kind === 'bundle_dropped')?.detail).toMatchObject({ machine: 'ops', reason: 'expired' });
    r.say(SAFE); r.run(5000); expect(r.ops()).toEqual([OPCODE.SET_MODE]);
  });
  it('delivers a command after a short cut', () => {
    const r = rig(true); r.run(1000); r.g.network!.setLine(false); r.say(SAFE); r.run(4000); r.g.network!.setLine(true); r.run(15_000);
    expect(r.ops()).toEqual([OPCODE.SET_MODE]);
  });
  it('carries commands later over a slow line, and repeats what a bad line loses', () => {
    const r = rig(true), n = r.g.network!; r.run(1000);
    n.setLineQuality({ latencyMs: 1500 }); expect(n.lineQuality).toEqual({ latencyMs: 1500, jitterMs: 3, loss: 0 });
    r.say(PING); r.run(1000); expect(r.ops()).toEqual([]); r.run(9000); expect(r.ops()).toEqual([OPCODE.PING]);
    n.setLineQuality({ latencyMs: 20, loss: 0.3 }); r.say(SAFE); r.run(15_000); expect(r.ops()).toEqual([OPCODE.PING, OPCODE.SET_MODE]);
    for (const bad of [{ loss: 2 }, { latencyMs: 5001 }, { latencyMs: 4000, jitterMs: 1001 }, { latencyMs: NaN }]) expect(() => n.setLineQuality(bad)).toThrow(RangeError); expect(n.lineQuality.loss).toBe(0.3);
    n.setLineQuality({ loss: 1 }); r.say(PING); r.run(25_000); n.setLineQuality({ loss: 0 }); r.run(60_000); expect(r.ops()).toHaveLength(2);
  });
  it('goes on when the clock of the computer is set back', () => {
    const r = rig(true); r.run(1000); r.setClock(-3_600_000); r.g.networkTick(); r.say(SAFE); r.run(1000); expect(r.sent.some((c) => c.opcode === OPCODE.SET_MODE)).toBe(true);
  });
  it('notes a command that arrives when the craft is gone', () => {
    const r = rig(true); r.say(PING); r.g.flightClosed('sim', r.link); expect(() => r.run(1000)).not.toThrow();
    expect(r.ops()).toEqual([]); expect(r.events().some((e) => e.kind === 'uplink_lost')).toBe(true);
  });
  it('refuses bytes that are not a command at the uplink', () => {
    const r = rig(true); r.g.network!.send('sim', Uint8Array.of(1), START, r.link); expect(() => r.run(1000)).not.toThrow();
    expect(r.events().find((e) => e.kind === 'uplink_lost')?.detail.reason).toMatch(/not a command/);
  });
  it('does not give a command to a craft that connected after it was sent', () => {
    for (const greets of [false, true]) {
      const r = rig(true); r.run(1000); r.g.network!.setLine(false); r.say(SAFE); r.g.flightClosed('sim', r.link);
      const next = r.newLink(); r.g.flightConnected('sim', next); if (greets) r.g.flightText('sim', JSON.stringify(hello));
      r.g.network!.setLine(true); r.run(15_000);
      expect(r.ops()).toEqual([]); expect(r.events().find((e) => e.kind === 'uplink_lost')?.detail.reason).toBe('the connection changed');
    }
  });
  it('sends a release after the commands before it, also when one is lost', () => {
    for (const lost of [false, true]) {
      const r = rig(true, 2); r.run(1000); expect(r.g.handleMessage('operator', { type: 'contact_hold', action: 'arm', durationS: 300 })).toBeNull(); r.texts.length = 0;
      if (lost) r.g.network!.setLine(false);
      r.say(PING); expect(r.g.handleMessage('operator', { type: 'contact_hold', action: 'release' })).toBeNull();
      const release = () => r.texts.findIndex((t) => t.includes('RELEASE')); expect(release()).toBe(-1);
      r.run(1000); if (lost) { expect(release()).toBe(-1); r.run(25_000); }
      expect(release()).toBeGreaterThan(-1); expect(r.texts.indexOf('PING')).toBe(lost ? -1 : release() - 1); expect(r.texts.filter((t) => t.includes('RELEASE'))).toHaveLength(1);
    }
  });
  it('shows the network only to those who see the security log', () => {
    const r = rig(true); r.say(PING); r.run(1000);
    const view = r.g.snapshot('operator', 0, 'CYBER').network!;
    expect(view.machines.map((m) => m.id)).toEqual(['ops', 'services', 'gateway', 'uplink']); expect(view.frames).toBeGreaterThan(20); expect(view.bundles.length).toBeLessThanOrEqual(20);
    expect(r.g.snapshot('operator', 0, 'PAYLOAD')).not.toHaveProperty('network');
  });
  const planned = () => {
    const r = rig(true); expect(r.g.sendSchedule('sim')).toBe(true); r.run(2000);
    const plans = () => r.g.snapshot('operator', 0, 'FLIGHT').view!.commandPlans!;
    const pass = plans().passes.find((p) => p.startMs <= plans().nowMs && plans().nowMs <= p.endMs)!;
    r.g.handleMessage('operator', { type: 'command_plan', action: 'create', passId: pass.id, command: PING, startMs: plans().nowMs, endMs: pass.endMs }, 'FLIGHT');
    r.g.handleMessage('operator', { type: 'command_plan', action: 'approve', passId: pass.id, draftNumber: 1 }, 'FLIGHT');
    const results = () => plans().passes.find((p) => p.id === pass.id)!.plan!.results!.map((x) => x.result);
    return { ...r, results, id: () => r.g.snapshot('operator', 0, 'FLIGHT').view!.commandAudit[0].commandId };
  };
  it('never sends a planned command twice after a send that found the operations machine off', () => {
    const r = planned(), n = r.g.network!;
    n.setPower('ops', false); r.say(PING); const first = r.id(); expect(r.results()).toEqual(['failed']);
    n.setPower('ops', true); r.say(PING); expect(r.results()).toEqual(['sent']); r.run(2000);
    expect(r.g.handleMessage('operator', { type: 'resend', commandId: first }, 'FLIGHT')).toMatch(/tried again/u);
    r.run(2000); expect(r.ops().filter((o) => o === OPCODE.PING)).toHaveLength(1);
  });
  it('frees a planned command lost at the uplink only when no copy of it can still go out', () => {
    for (const dropCopies of [true, false]) {
      const r = planned(), n = r.g.network!; n.setProtection({ dropCopies }); n.setLine(false); r.say(PING); r.g.flightClosed('sim', r.link);
      const next = r.newLink(); r.g.flightConnected('sim', next); r.g.flightText('sim', JSON.stringify(hello)); n.setLine(true); r.run(15_000);
      expect(r.events().find((e) => e.kind === 'uplink_lost')?.detail.reason).toBe('the connection changed');
      expect(r.results()).toEqual([dropCopies ? 'failed' : 'sent']);
    }
  });
  it('keeps the two craft apart', () => {
    const got: string[] = [], n = new CommandNetwork({ startMs: START, onUplink: (id, b) => { got.push(`${id} ${b[0]}`); } });
    n.send('phone', Uint8Array.of(7), START, 'a'); n.send('sim', Uint8Array.of(8), START, 'b'); n.tick(START + 1000); expect(got).toEqual(['phone 7', 'sim 8']);
  });
  it('ends a capture at the time asked for', () => {
    const r = rig(true); r.run(2000); const early = r.g.network!.capture({ toMs: START + 1999 }); r.say(PING); r.run(3000);
    expect(Buffer.from(r.g.network!.capture({ toMs: START + 1999 }))).toEqual(Buffer.from(early)); expect(r.g.network!.capture().length).toBeGreaterThan(early.length);
    // The network goes on when the clock of the computer is set back. It cannot know how much time passed until it first runs again,
    // so a computer time is only right from then on.
    // The end time is part of an export: the next command goes 1 ms after it.
    r.setClock(-3_600_000); r.run(1000);
    const then = START + 6000 - 3_600_000, mid = r.g.network!.capture(); r.setClock(1); r.say(PING); r.run(3000);
    expect(Buffer.from(r.g.network!.capture({ toMs: then }))).toEqual(Buffer.from(mid)); expect(r.g.network!.capture().length).toBeGreaterThan(mid.length);
  });
  it('gives the capture to security positions, with TLS secrets only on request', async () => {
    const srv = await startServer({ port: 0, sessionsDir: folder(), schedulesDir, liveSchedule: false, broadcastMs: 50, network: true });
    const off = await startServer({ port: 0, sessionsDir: folder(), schedulesDir, liveSchedule: false });
    try {
      const get = (q: string, port = srv.port) => fetch(`http://localhost:${port}/api/network/capture?${q}`);
      srv.ground.network!.send('sim', Uint8Array.of(1), Date.now(), null); await new Promise((ok) => setTimeout(ok, 600));
      const plain = Buffer.from(await (await get('pos=CYBER')).arrayBuffer()), open = Buffer.from(await (await get('pos=CYBER&keys=1')).arrayBuffer());
      expect(plain.readUInt32LE(0)).toBe(0x0a0d0d0a); expect(plain.includes('TRAFFIC_SECRET')).toBe(false); expect(open.includes('CLIENT_TRAFFIC_SECRET_0')).toBe(true);
      expect((await get('pos=CYBER&site=station')).status).toBe(200);
      expect((await get('pos=PAYLOAD')).status).toBe(403); expect((await get('pos=CYBER&site=moon')).status).toBe(400); expect((await get('pos=NOBODY')).status).toBe(400);
      expect((await get('pos=CYBER', off.port)).status).toBe(404);
    } finally { await srv.close(); await off.close(); }
  });
});

describe('controls for the program that runs the server', () => {
  const forged = (opcode: number, commandId: number) => encode({ kind: 'command', seq: 1, utcMs: START, playback: false, opcode, commandId } as never);
  it('runs its programs on the machines and shows it every frame', () => {
    const got: string[] = []; let frames = 0;
    const r = rig(true, 1, { onFrame: () => { frames++; }, apps: { uplink: { ear: { udp: [5000], datagram: (h, d) => { got.push(`${d.from.ip} ${Buffer.from(d.data).toString()}`); } } }, services: { mouth: {} } } });
    r.run(1000); const n = r.g.network!, h = n.host('services', 'mouth'); h.sendTo('uplink', 5000, new TextEncoder().encode('hello'), h.bind()); r.run(1000);
    expect(got).toEqual(['192.0.2.53 hello']); expect(frames).toBe(n.view().frames);
  });
  it('sends what the network delivers, but never a command to the simulator', () => {
    const r = rig(true), n = r.g.network!; r.run(1000);
    n.sendBundle('sim', { payload: forged(OPCODE.PING, 77), lifetimeMs: 20_000 }, START + 1000); n.sendBundle('sim', { payload: encode({ kind: 'command', seq: 1, utcMs: START, playback: false, opcode: OPCODE.SET_FAULT, commandId: 78, fault: 1, active: 1 } as never), lifetimeMs: 20_000 }, START + 1000);
    r.run(2000); expect(r.sent.filter((c) => c.commandId === 77 || c.commandId === 78).map((c) => c.commandId)).toEqual([77]);
    expect(r.events().find((e) => e.kind === 'uplink_lost')?.detail).toEqual({ commandId: 78, reason: 'not a command for the spacecraft' });
  });
  it('switches each protection, and carries commands all the time', () => {
    const r = rig(true), n = r.g.network!, wire = () => Buffer.from(n.capture({ site: 'control' })), pings = () => r.ops().length;
    expect(n.protection).toEqual({ integrity: 'require', tls: 'required', dropCopies: true });
    r.run(1000); r.say(PING); r.run(3000); expect(pings()).toBe(1);
    n.setProtection({ tls: 'off' }); r.say(PING); r.run(5000); expect(pings()).toBe(2);
    expect(wire().includes(Buffer.from(encode(r.sent.at(-1)! as never)))).toBe(true); // the command is readable now
    const copy = { payload: forged(OPCODE.PING, 90), lifetimeMs: 20_000, createdMs: START, sequence: 500 }, again = () => { n.sendBundle('sim', { ...copy, createdMs: START + 9000 }, START + 9000); r.run(2000); };
    again(); again(); expect(r.sent.filter((c) => c.commandId === 90)).toHaveLength(1);
    n.setProtection({ dropCopies: false }); expect(n.protection).toEqual({ integrity: 'require', tls: 'off', dropCopies: false });
    again(); expect(r.sent.filter((c) => c.commandId === 90)).toHaveLength(2);
    n.setProtection({ integrity: 'off', tls: 'required' }); r.say(SAFE); r.run(5000); expect(r.ops().at(-1)).toBe(OPCODE.SET_MODE); expect(r.bundles().filter((b) => b.action === 'delivered').at(-1).bundle.integrity).toBe('not checked');
  });
  it('loses a command while the operations machine is off, and has it in the audit', () => {
    const r = rig(true), n = r.g.network!; r.run(1000); n.setPower('ops', false); expect(r.say(PING)).toBeNull();
    expect(n.sendBundle('sim', { payload: forged(OPCODE.PING, 77), lifetimeMs: 20_000 }, START + 1000)).toBe(false);
    expect(r.g.snapshot('operator', 0, 'CYBER').view!.commandAudit.filter((a) => a.name === 'PING')).toHaveLength(1);
    expect(r.events().find((e) => e.kind === 'uplink_lost')?.detail.reason).toBe('the operations machine is off');
    r.run(2000); n.setPower('ops', true); r.run(10_000); expect(r.ops()).toEqual([]); r.say(SAFE); r.run(5000); expect(r.ops()).toEqual([OPCODE.SET_MODE]);
  });
  it.each(['ops', 'gateway', 'uplink'])('changes the protections while %s is off, and carries commands afterwards', (machine) => {
    const r = rig(true), n = r.g.network!; r.say(PING); r.run(2000); n.setPower(machine, false);
    n.setProtection({ tls: 'off', integrity: 'off', dropCopies: false }); expect(n.protection).toEqual({ tls: 'off', integrity: 'off', dropCopies: false });
    r.run(1000); n.setPower(machine, true); r.say(PING); r.run(9000); expect(r.ops()).toEqual([OPCODE.PING, OPCODE.PING]);
    n.setPower(machine, false); n.setProtection({ tls: 'required', integrity: 'require' }); n.setPower(machine, true); r.say(SAFE); r.run(9000);
    expect(r.ops()).toEqual([OPCODE.PING, OPCODE.PING, OPCODE.SET_MODE]); expect(r.bundles().filter((b) => b.action === 'delivered').at(-1).bundle.integrity).toBe('valid');
  });
  it('goes on after an error of the listener or of a program', () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined), fail = () => { throw new Error('host program'); };
    try {
      const r = rig(true, 1, { onFrame: fail, apps: { uplink: { bad: { udp: [5000], start: fail, datagram: fail, timer: fail } }, services: { mouth: {} } } });
      const n = r.g.network!, h = n.host('services', 'mouth'); h.sendTo('uplink', 5000, Uint8Array.of(1), h.bind()); n.host('uplink', 'bad').after(10, 'x');
      r.say(PING); r.run(2000); expect(r.ops()).toEqual([OPCODE.PING]);
      expect(new Set(said.mock.calls.map((c) => c[0]))).toEqual(new Set(['frame listener:', 'program bad on uplink:']));
    } finally { said.mockRestore(); }
  });
  it('sends nothing to a craft that has not said hello', () => {
    const r = rig(true), n = r.g.network!; r.run(1000); r.g.flightConnected('sim', r.newLink());
    n.sendBundle('sim', { payload: forged(OPCODE.PING, 77), lifetimeMs: 20_000 }, START + 1000); r.run(2000);
    expect(r.ops()).toEqual([]); expect(r.events().find((e) => e.kind === 'uplink_lost')?.detail).toEqual({ commandId: 77, reason: 'the craft has not said hello' });
  });
  it('switches a machine off and on', () => {
    const r = rig(true), n = r.g.network!; r.run(1000); n.setPower('gateway', false); expect(n.isOn('gateway')).toBe(false); r.say(PING); r.run(5000); expect(r.ops()).toEqual([]);
    n.setPower('gateway', true); r.run(14_000); expect(r.ops()).toEqual([OPCODE.PING]); expect(n.line).toBe(true); n.setLine(false); expect(n.line).toBe(false);
  });
});
