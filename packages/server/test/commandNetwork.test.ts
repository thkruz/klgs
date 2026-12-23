import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPCODE, SequenceCounter, decode, encode } from '@klgs/mission-klsat/codec';
import type { Command } from '@klgs/mission-klsat/codec';
import type { CommandMessage, ConsolePosition, Role } from '@klgs/mission/api';
import { Ground } from '../src/ground';
import { startServer } from '../src/app';
import { CommandNetwork } from '../src/commandNetwork';

const hello = JSON.parse(JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/protocol/hello-fixtures.json'), 'utf8')).find((f: { name: string }) => f.name === 'hello-sim-klsat-2').text);
delete hello.craft.radio; // no modeled radio link: every frame arrives
const dirs: string[] = [];
const folder = () => { const d = mkdtempSync(join(tmpdir(), 'klgs-network-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const schedulesDir = join(__dirname, '..', 'schedules'), START = Date.UTC(2026, 11, 19, 6);
const PING: CommandMessage = { type: 'command', name: 'PING' }, SAFE: CommandMessage = { type: 'command', name: 'SET_MODE', mode: 0, confirmed: true };

function rig(network: boolean) {
  const dir = folder(); let t = START;
  const g = new Ground({ sessionsDir: dir, schedulesDir, port: 0, hosts: [], liveSchedule: true, ootkVersion: 'test', now: () => t, network });
  const sent: Command[] = [], seq = new SequenceCounter();
  const link = { send: (d: unknown) => { if (typeof d !== 'string') sent.push(decode(d as Uint8Array) as Command); }, close: () => undefined };
  g.flightConnected('sim', link); g.flightText('sim', JSON.stringify(hello));
  const ch = { physical: null, simulated: 50, effective: 50, source: 2, policy: 1, quality: 0, sampleAgeMs: 0 };
  const hk = () => g.flightBinary('sim', encode({ utcMs: t, playback: false, kind: 'housekeeping', seq: seq.next(1), mode: 1, missionElapsedS: 10, contact: 1, sun: 2, linkMode: 1, channels: Array(7).fill(ch), imageCount: 0, lastImageId: 0, commandsAccepted: 0, commandsRejected: 0 } as never));
  hk();
  return {
    g, link, say: (m: CommandMessage, position: ConsolePosition = 'FLIGHT', role: Role = 'operator') => g.handleMessage(role, m, position),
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
  it('goes on when the clock of the computer is set back', () => {
    const r = rig(true); r.run(1000); r.setClock(-3_600_000); r.g.networkTick(); r.say(SAFE); r.run(1000); expect(r.sent.some((c) => c.opcode === OPCODE.SET_MODE)).toBe(true);
  });
  it('notes a command that arrives when the craft is gone', () => {
    const r = rig(true); r.say(PING); r.g.flightClosed('sim', r.link); expect(() => r.run(1000)).not.toThrow();
    expect(r.ops()).toEqual([]); expect(r.events().some((e) => e.kind === 'uplink_lost')).toBe(true);
  });
  it('refuses bytes that are not a command at the uplink', () => {
    const r = rig(true); r.g.network!.send('sim', Uint8Array.of(1), START); expect(() => r.run(1000)).not.toThrow();
    expect(r.events().find((e) => e.kind === 'uplink_lost')?.detail.reason).toMatch(/not a command/);
  });
  it('shows the network only to those who see the security log', () => {
    const r = rig(true); r.say(PING); r.run(1000);
    const view = r.g.snapshot('operator', 0, 'CYBER').network!;
    expect(view.machines.map((m) => m.id)).toEqual(['ops', 'services', 'gateway', 'uplink']); expect(view.frames).toBeGreaterThan(20); expect(view.bundles.length).toBeLessThanOrEqual(20);
    expect(r.g.snapshot('operator', 0, 'PAYLOAD')).not.toHaveProperty('network');
  });
  it('keeps the two craft apart', () => {
    const got: string[] = [], n = new CommandNetwork({ startMs: START, onUplink: (id, b) => { got.push(`${id} ${b[0]}`); } });
    n.send('phone', Uint8Array.of(7), START); n.send('sim', Uint8Array.of(8), START); n.tick(START + 1000); expect(got).toEqual(['phone 7', 'sim 8']);
  });
  it('gives the capture to security positions, with TLS secrets only on request', async () => {
    const srv = await startServer({ port: 0, sessionsDir: folder(), schedulesDir, liveSchedule: false, broadcastMs: 50, network: true });
    const off = await startServer({ port: 0, sessionsDir: folder(), schedulesDir, liveSchedule: false });
    try {
      const get = (q: string, port = srv.port) => fetch(`http://localhost:${port}/api/network/capture?${q}`);
      srv.ground.network!.send('sim', Uint8Array.of(1), Date.now()); await new Promise((ok) => setTimeout(ok, 600));
      const plain = Buffer.from(await (await get('pos=CYBER')).arrayBuffer()), open = Buffer.from(await (await get('pos=CYBER&keys=1')).arrayBuffer());
      expect(plain.readUInt32LE(0)).toBe(0x0a0d0d0a); expect(plain.includes('TRAFFIC_SECRET')).toBe(false); expect(open.includes('CLIENT_TRAFFIC_SECRET_0')).toBe(true);
      expect((await get('pos=CYBER&site=station')).status).toBe(200);
      expect((await get('pos=PAYLOAD')).status).toBe(403); expect((await get('pos=CYBER&site=moon')).status).toBe(400); expect((await get('pos=NOBODY')).status).toBe(400);
      expect((await get('pos=CYBER', off.port)).status).toBe(404);
    } finally { await srv.close(); await off.close(); }
  });
});
