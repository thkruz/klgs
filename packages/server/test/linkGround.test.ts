import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPCODE, SequenceCounter, decode, encode } from '@klgs/mission-klsat/codec';
import type { Command, Packet } from '@klgs/mission-klsat/codec';
import type { ClientMessage, ConsolePosition, Role } from '@klgs/mission/api';
import { decodeEp, exportSecretKeyFile } from '@klgs/link-security';
import { decodeSpacePacket } from '@klgs/link-frames';
import { startServer } from '../src/app';
import { Ground } from '../src/ground';
import { linkFileName } from '../src/linkFile';
import { LinkCraft } from './linkCraft';

const fixture = JSON.parse(JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/protocol/hello-fixtures.json'), 'utf8')).find((f: { name: string }) => f.name === 'hello-sim-klsat-2').text);
const START = Date.UTC(2026, 11, 19, 6), SCID = 0x0a2, dirs: string[] = [];
const folder = () => { const d = mkdtempSync(join(tmpdir(), 'klgs-link-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const PING = { type: 'command', name: 'PING' } as ClientMessage, SAFE = { type: 'command', name: 'SET_MODE', mode: 0, confirmed: true } as ClientMessage;

interface RigOptions { framed?: boolean; network?: boolean; radio?: boolean; dir?: string; resume?: string; craft?: LinkCraft; t?: number; keyFile?: string }
function rig(o: RigOptions = {}) {
  const framed = o.framed ?? true, dir = o.dir ?? folder();
  let t = o.t ?? START;
  const g = new Ground({
    sessionsDir: dir, schedulesDir: join(__dirname, '..', 'schedules'), port: 0, hosts: [], liveSchedule: true, ootkVersion: 'test',
    now: () => t, network: o.network, resumeSession: o.resume, random: () => 0.25, linkKeyFile: o.keyFile,
  });
  const craft = o.craft ?? new LinkCraft(SCID), seq = new SequenceCounter();
  const texts: any[] = [], raw: Uint8Array[] = [], ran: Command[] = [], plain: Command[] = [];
  let connected = true, answers = true;
  const answer = (c: Command, send: (b: Uint8Array) => void) => {
    if (!answers) return;
    for (const stage of [1, 2]) send(encode({ kind: 'verification', seq: seq.next(9), utcMs: t, playback: false, commandId: c.commandId, stage, reason: 0, payload: c.opcode === OPCODE.LIST_IMAGES && stage === 2 ? { type: 'list', images: [] } : { type: 'none' } }));
  };
  craft.onCommand = (data) => { const c = decode(data) as Command; ran.push(c); answer(c, (b) => craft.telemetry(0, b)); };
  craft.send = (b) => { if (connected) g.flightBinary('sim', b); };
  const newLink = () => ({
    send: (d: any) => {
      if (typeof d === 'string') { const m = JSON.parse(d); texts.push(m); if (m.type === 'link_reset') g.flightText('sim', JSON.stringify(craft.reset(m))); return; }
      const bytes = Uint8Array.from(d); raw.push(bytes);
      if (bytes[0] === 0xeb) craft.receive(bytes);
      else { const c = decode(bytes) as Command; plain.push(c); answer(c, (b) => g.flightBinary('sim', b)); }
    }, close: () => undefined,
  });
  const link = newLink();
  const hello = structuredClone(fixture);
  if (!o.radio) delete hello.craft.radio;
  if (framed) hello.capabilities = { ...hello.capabilities, link: { version: 1, scid: SCID } };
  const connect = (l = link) => { connected = true; g.flightConnected('sim', l); g.flightText('sim', JSON.stringify(hello)); };
  connect();
  const ch = { physical: null, simulated: 50, effective: 50, source: 2, policy: 1, quality: 0, sampleAgeMs: 0 };
  const hk = (): Packet => ({ utcMs: t, playback: false, kind: 'housekeeping', seq: seq.next(1), mode: 1, missionElapsedS: 10, contact: 1, sun: 2, linkMode: 1, channels: Array(7).fill(ch), imageCount: 0, lastImageId: 0, captureState: 0, recorderDepth: 0, bootCount: 1 }) as Packet;
  const beat = () => { if (!connected) return; if (framed) { craft.idle(); craft.telemetry(0, encode(hk())); } else g.flightBinary('sim', encode(hk())); };
  const say = (m: ClientMessage, position: ConsolePosition = 'FLIGHT', role: Role = 'operator') => g.handleMessage(role, m, position);
  const snap = (role: Role = 'operator', position: ConsolePosition = 'FLIGHT') => g.snapshot(role, 0, position);
  const folderOf = () => join(dir, g.missionId);
  const r = {
    g, dir, craft, texts, raw, plain, say, snap, connect, folderOf,
    now: () => t,
    ran: () => ran.filter((c) => c.opcode !== OPCODE.LIST_IMAGES),
    run: (ms = 2000) => { for (let i = 0; i < ms; i += 250) { t += 250; if (i % 1000 === 0) beat(); g.networkTick(); } },
    reconnect: () => { connect(newLink()); },
    drop: () => { connected = false; g.flightClosed('sim', link, 'test'); },
    quiet: (on: boolean) => { answers = !on; },
    view: (position: ConsolePosition = 'FLIGHT', role: Role = 'operator') => snap(role, position).links!.sim!,
    last: () => snap('instructor').view!.commands.at(-1)! as any,
    commands: () => snap('instructor').view!.commands as any[],
    events: () => readFileSync(join(folderOf(), 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
    security: (procedure: string, more: object = {}, position: ConsolePosition = 'CYBER', role: Role = 'operator') => say({ type: 'linkSecurity', target: 'sim', procedure, ...more } as ClientMessage, position, role),
    cop1: (directive: string, more: object = {}, position: ConsolePosition = 'COMMS', role: Role = 'operator') => say({ type: 'cop1', target: 'sim', directive, ...more } as ClientMessage, position, role),
  };
  return r;
}
const LINK_FILE = linkFileName('sim', SCID);
/** Only a mission with a schedule on board can be resumed. */
const schedule = (r: ReturnType<typeof rig>) => { expect(r.say({ type: 'schedule_send' } as ClientMessage, 'FLIGHT', 'instructor')).toBeNull(); };
const newest = (r: ReturnType<typeof rig>, name: string) => r.commands().filter((c) => c.name === name).sort((a, b) => b.commandId - a.commandId)[0];

describe('a craft without the capability', () => {
  it('gets the plain packets of before and its plain packets are taken', () => {
    const r = rig({ framed: false });
    r.run(); expect(r.say(PING)).toBeNull(); expect(r.say(SAFE)).toBeNull(); r.run();
    expect(r.texts.find((m) => m.type === 'paired')).not.toHaveProperty('link');
    expect(r.raw.length).toBeGreaterThanOrEqual(2);
    for (const b of r.raw) expect(Buffer.from(encode(decode(b))).equals(Buffer.from(b))).toBe(true);
    expect(newest(r, 'PING')).not.toHaveProperty('link');
    expect(r.snap()).not.toHaveProperty('links');
    expect(r.snap().interfaces.targets.find((x) => x.target === 'sim')!.packetsRx).toBeGreaterThan(2);
    expect(existsSync(join(r.folderOf(), LINK_FILE))).toBe(false);
    expect(r.cop1('terminate')).toMatch(/no space link/);
    r.g.airUplink('sim', Uint8Array.of(1)); expect(r.raw.at(-1)).not.toEqual(Uint8Array.of(1));
  });
});

describe('a craft with frames', () => {
  it.each([false, true])('carries telemetry and commands in frames (ground network %s)', (network) => {
    const r = rig({ network });
    expect(r.texts.find((m) => m.type === 'paired').link).toBe(1);
    r.run(3000);
    expect(r.view().fop.state).toBe(1);
    expect(r.say(PING)).toBeNull(); r.run(3000);
    expect(r.ran().map((c) => c.opcode)).toEqual([OPCODE.PING]);
    expect(newest(r, 'PING')).toMatchObject({ link: { state: 'confirmed' } });
    expect(r.say(SAFE)).toBeNull(); r.run(3000);
    expect(r.craft.commands.at(-1)!.vc).toBe(1);
    expect(r.say({ type: 'resend', commandId: newest(r, 'SET_MODE').commandId } as ClientMessage)).toBeNull(); r.run(3000);
    expect(r.craft.commands.filter((c) => c.vc === 1)).toHaveLength(2);
    expect(r.raw.every((b) => b[0] === 0xeb)).toBe(true);
  });
  it('sends an instructor command and takes its answer as plain packets', () => {
    const r = rig(); r.run();
    const before = r.view().up.cltus;
    r.say({ type: 'command', name: 'SET_FAULT', faultId: 1, state: 1 } as unknown as ClientMessage, 'FLIGHT', 'instructor'); r.run();
    expect(r.plain.map((c) => c.opcode)).toEqual([OPCODE.SET_FAULT]);
    expect(r.events().filter((e) => e.kind === 'verification' && e.detail.commandId === r.plain[0].commandId).map((e) => e.detail.stage)).toEqual(['accepted', 'completed']);
    expect(r.view().up.cltus).toBe(before);
  });
  it('refuses a command without the service, with a reason, and sends it expedited when asked', () => {
    const r = rig(); r.run();
    expect(r.cop1('terminate')).toBeNull(); r.run();
    expect(r.say(PING)).toMatch(/not active/);
    expect(r.say({ ...PING, expedited: true } as ClientMessage)).toBeNull(); r.run();
    expect(r.craft.commands.at(-1)!.vc).toBe(1);
    expect(r.say(SAFE)).toBeNull();
  });
  it('gives up at the connection change, never runs the command later, and says that the outcome is unknown', () => {
    const r = rig(); r.run();
    r.craft.farm.receive({ type: 'AD', ns: 200 }, true); // a lockout: nothing is accepted
    r.say(PING); expect(r.ran()).toEqual([]);
    r.drop(); r.reconnect();
    expect(newest(r, 'PING').link).toMatchObject({ state: 'unknown' });
    expect(r.events().some((e) => e.kind === 'uplink_outcome' && e.detail.outcome === 'unknown')).toBe(true);
    r.run(3000); expect(r.view().clcw!.lockout).toBe(true);
    expect(r.say(PING)).toMatch(/not active/);
    expect(r.say(SAFE)).toBeNull(); r.run();
    expect(r.ran().map((c) => c.opcode)).toEqual([OPCODE.SET_MODE]);
    expect(r.cop1('init-ad-unlock')).toBeNull(); r.run(3000);
    expect(r.say(PING)).toBeNull(); r.run();
    expect(newest(r, 'PING').link.state).toBe('confirmed');
  });
  it('says in the hold how many commands COP-1 already has', () => {
    const r = rig(); r.run();
    r.craft.farm.receive({ type: 'AD', ns: 200 }, true);
    r.say(PING);
    expect(r.say({ type: 'command_hold', action: 'place', reason: 'test' }, 'CYBER')).toBeNull();
    expect(JSON.stringify(r.snap('operator', 'CYBER'))).toContain('"withCop1":1');
  });
});

describe('authority', () => {
  it('leaves COP-1 to COMMS, FLIGHT and the instructor, and keys to CYBER and the instructor', () => {
    const r = rig(); r.run();
    expect(r.cop1('set-window', { value: 5 }, 'PAYLOAD')).toMatch(/belongs to COMMS/);
    expect(r.cop1('set-window', { value: 5 }, 'WALL')).toMatch(/read-only/);
    expect(r.cop1('set-window', { value: 5 })).toBeNull();
    expect(r.cop1('set-t1', { value: 4000 })).toBeNull();
    expect(r.cop1('auto-start', { on: false })).toBeNull();
    expect(r.view().fop).toMatchObject({ window: 5, t1Ms: 4000, autoStart: false });
    expect(r.security('ping', {}, 'COMMS')).toMatch(/belong to CYBER/);
    expect(r.security('stop-sa', { spi: 4 })).toMatch(/no other association/);
    expect(r.security('set-arsn', { spi: 4, counter: 5 })).toMatch(/refuses this/);
    expect(r.security('verify-keys', { keyIds: [128] })).toBeNull(); r.run();
    expect(r.view('CYBER').security!.procedures.at(-1)).toMatchObject({ name: 'verify-keys', state: 'done' });
    expect(r.events().filter((e) => e.kind === 'link_security').map((e) => e.detail)).toEqual([{ role: 'operator', position: 'CYBER', procedure: 'verify-keys', keyIds: [128] }]);
  });
  it('shows security only to the positions that see it', async () => {
    const r = rig(); r.run(); r.security('ping'); r.run();
    for (const p of ['CYBER', 'FLIGHT'] as const) expect(r.view(p)).toHaveProperty('security');
    for (const p of ['COMMS', 'PAYLOAD', 'WALL'] as const) {
      expect(r.view(p)).not.toHaveProperty('security');
      expect(JSON.stringify(r.snap('operator', p))).not.toMatch(/link_security|started by operator/);
    }
    expect(r.view('COMMS', 'instructor')).toHaveProperty('security');
  });
  it('does the same in /api/state', async () => {
    const s = await startServer({ port: 0, devToken: 'dev', sessionsDir: folder(), broadcastMs: 50, quiet: true });
    try {
      const craft = new LinkCraft(SCID); craft.send = (b) => s.ground.flightBinary('sim', b);
      s.ground.flightConnected('sim', { send: () => undefined, close: () => undefined });
      const hello = structuredClone(fixture); hello.capabilities = { ...hello.capabilities, link: { version: 1, scid: SCID } };
      s.ground.flightText('sim', JSON.stringify(hello));
      const get = async (q: string) => (await (await fetch(`http://127.0.0.1:${s.port}/api/state?${q}`)).json()).links.sim;
      expect(await get('role=operator&pos=CYBER')).toHaveProperty('security');
      expect(await get('role=operator&pos=COMMS')).not.toHaveProperty('security');
      expect(await get('role=operator&pos=WALL')).not.toHaveProperty('security');
      expect(await get('role=instructor&pos=COMMS')).toHaveProperty('security');
    } finally { await s.close(); }
  });
});

describe('restart and resynchronization', () => {
  it('goes on with numbers and keys after a restart of the server', () => {
    const a = rig(); a.run(); schedule(a); a.security('change-key', { spi: 4 }); a.run(40_000);
    expect(a.view('CYBER').security!.procedures.at(-1)!.state).toBe('done');
    a.say(SAFE); a.run(); a.g.close();
    const b = rig({ dir: a.dir, resume: a.g.missionId, craft: a.craft, t: a.now() }); b.run(3000);
    expect(b.g.missionId).toBe(a.g.missionId);
    expect(b.view('CYBER').security!.associations.find((x) => x.spi === 14)).toMatchObject({ state: 'operational', inUse: true });
    expect(b.say(SAFE)).toBeNull(); expect(b.say(PING)).toBeNull(); b.run();
    expect(b.ran().map((c) => c.opcode)).toEqual([OPCODE.SET_MODE, OPCODE.PING]);
  });
  it('starts both sides again before the first command of a new mission, and when the craft comes back empty', () => {
    const a = rig(); a.run(3000);
    expect(a.texts.map((m) => m.type).slice(0, 2)).toEqual(['link_reset', 'paired']);
    a.say(SAFE); a.say(PING); a.run(); expect(a.ran()).toHaveLength(2);
    a.reconnect(); a.run(3000);
    expect(a.texts.filter((m) => m.type === 'link_reset')).toHaveLength(1);
    schedule(a); const old = a.raw.map((x) => x.slice()); a.g.close();
    const b = rig({ dir: a.dir, resume: a.g.missionId, t: a.now() }); b.run(6000);
    expect(b.texts.filter((m) => m.type === 'link_reset')).toHaveLength(1);
    for (const cltu of old.filter((x) => x[0] === 0xeb)) b.craft.receive(cltu);
    // FARM-1 comes before security, so old frames can stop the service, which an operator then starts again.
    expect(b.ran()).toEqual([]); expect(b.say(SAFE)).toBeNull(); b.run(3000);
    expect(b.cop1('init-ad-unlock')).toBeNull(); b.run(3000);
    expect(b.say(PING)).toBeNull(); b.run(3000);
    expect(b.ran().map((c) => c.opcode)).toEqual([OPCODE.SET_MODE, OPCODE.PING]);
  });
  it('gives the simulator the answer of its shared fixture back out of protected frames only', () => {
    const f = JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/protocol/fixtures.json'), 'utf8')).find((x: any) => x.name === 'link-security-ping-reply');
    const packet = Uint8Array.from(Buffer.from(f.hex, 'hex'));
    const { data, apid, sequenceCount } = decodeSpacePacket(packet);
    expect([apid, sequenceCount]).toEqual([12, f.decoded.seq]);
    expect(Buffer.from(data.subarray(9)).toString('hex')).toBe(f.decoded.pduHex);
    expect(decodeEp(data.subarray(9))).toEqual({ kind: 'ping-reply' });
  });
  it('starts with a damaged file, says so, and works after the reset of the instructor', () => {
    const a = rig(); a.run(); schedule(a); a.say(SAFE); a.say(PING); a.run(); a.g.close();
    writeFileSync(join(a.folderOf(), LINK_FILE), '{"keys":"secret-text');
    const b = rig({ dir: a.dir, resume: a.g.missionId, craft: a.craft, t: a.now() }); b.run(3000);
    expect(JSON.stringify(b.snap('operator', 'CYBER'))).toMatch(/are damaged/);
    expect(b.say(SAFE)).toMatch(/resynchronize/); expect(b.say(PING)).toMatch(/resynchronize/);
    expect(JSON.stringify(b.events())).not.toContain('secret-text');
    expect(b.say({ type: 'link_reset', target: 'sim' })).toBeTruthy();
    expect(b.texts.some((m) => m.type === 'link_reset')).toBe(false);
    expect(b.say({ type: 'link_reset', target: 'sim' }, 'FLIGHT', 'instructor')).toBeNull();
    const message = b.texts.find((m) => m.type === 'link_reset');
    expect(Object.keys(message).sort()).toEqual(['keys', 'tcNumbersFrom', 'type']);
    b.run(3000);
    expect(JSON.stringify(b.snap())).not.toContain('link_reset');
    expect(b.say(SAFE)).toBeNull(); expect(b.say(PING)).toBeNull(); b.run();
    expect(b.ran().map((c) => c.opcode)).toEqual([OPCODE.SET_MODE, OPCODE.PING]);
  });
});

describe('the file of the link', () => {
  const file = (r: ReturnType<typeof rig>) => join(r.folderOf(), LINK_FILE);
  it.each(['{}', '[]', 'null', '', '{"scid":162,"keys":"x","security":{},"link":{"open":[]}}'])('starts with the content %s and blocks the link', (content) => {
    const a = rig(); a.run(); schedule(a); a.g.close();
    writeFileSync(file(a), content);
    const b = rig({ dir: a.dir, resume: a.g.missionId, craft: a.craft, t: a.now() }); b.run(3000);
    expect(b.say(SAFE)).toMatch(/resynchronize/);
    b.say({ type: 'link_reset', target: 'sim' }, 'FLIGHT', 'instructor'); b.run();
    expect(b.say(SAFE)).toBeNull();
  });
  it('is one per craft', () => {
    const r = rig(); r.run();
    const mine = readFileSync(file(r), 'utf8'), hello = structuredClone(fixture);
    hello.capabilities = { ...hello.capabilities, link: { version: 1, scid: 0x0a1 } };
    r.g.flightText('sim', JSON.stringify(hello));
    expect(readdirSync(r.folderOf()).filter((f) => f.startsWith('link-secrets'))).toEqual([linkFileName('sim', 0x0a1), LINK_FILE]);
    expect(readFileSync(file(r), 'utf8')).toBe(mine);
  });
  it('is not written for frames that the ground rejects', () => {
    const r = rig(), old: Uint8Array[] = []; const stop = r.g.onCadu('sim', (c) => { old.push(c.slice()); }); r.run(4000); stop();
    r.craft.send = () => undefined; r.run();
    const at = statSync(file(r), { bigint: true }).mtimeNs, text = readFileSync(file(r), 'utf8');
    for (let i = 0; i < 12; i++) { r.g.flightBinary('sim', old.at(-1)!); r.run(1000); }
    expect(r.view().down.channels.length).toBeGreaterThan(0);
    expect(readFileSync(file(r), 'utf8')).toBe(text);
    expect(statSync(file(r), { bigint: true }).mtimeNs).toBe(at);
  });
  it('stops all but SAFE while it can not be written, and says so once', () => {
    const r = rig(); r.run(); rmSync(file(r)); mkdirSync(join(file(r), 'x'), { recursive: true });
    r.run(3000);
    r.say(PING); expect(JSON.stringify(newest(r, 'PING'))).toMatch(/not-sent.*can not store/);
    expect(r.say(PING)).toMatch(/can not store/);
    expect(r.say({ ...PING, expedited: true } as ClientMessage)).toMatch(/can not store/);
    expect(r.say(SAFE)).toBeNull(); r.run(3000);
    expect(r.ran().map((c) => c.opcode)).toEqual([OPCODE.SET_MODE]);
    expect(r.events().filter((e) => e.kind === 'link_save_failed')).toHaveLength(1);
    rmSync(file(r), { recursive: true }); r.run();
    expect(r.say(PING)).toBeNull(); r.run();
    expect(r.ran().map((c) => c.opcode)).toEqual([OPCODE.SET_MODE, OPCODE.PING]);
    expect(readdirSync(r.folderOf()).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});

describe('keys stay in one file', () => {
  it('has none of them in states, events, messages, logs, exports or errors', () => {
    const r = rig({ network: true }); r.run(3000);
    const first = exportSecretKeyFile(r.craft.sas.keys);
    r.security('change-key', { spi: 1 }); r.run(40_000); r.security('change-key', { spi: 17 }); r.run(40_000);
    expect(r.view('CYBER').security!.procedures.map((p) => p.state)).toEqual(['done', 'done']);
    const second = exportSecretKeyFile(r.craft.sas.keys);
    r.say({ type: 'link_reset', target: 'sim' }, 'FLIGHT', 'instructor'); r.run(3000);
    const prints = r.craft.sas.keys.list().filter((k) => k.state !== 'destroyed').map((k) => r.craft.sas.keys.fingerprint(k.id));
    const secrets = [...new Set([...prints, ...[first, second, exportSecretKeyFile(r.craft.sas.keys)].flatMap((t) => t.match(/[0-9a-f]{64}/gi) ?? [])])];
    expect(secrets.length).toBeGreaterThan(10);
    const evidence = r.g.exportEvidence();
    const files = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? files(join(d, f)) : [join(d, f)]));
    const all = files(r.dir);
    expect(all.filter((f) => f.endsWith(LINK_FILE))).toEqual([join(r.folderOf(), LINK_FILE)]);
    expect(files(evidence).some((f) => f.includes('link-secrets'))).toBe(false);
    const shown = [...all.filter((f) => !f.endsWith(LINK_FILE)).map((f) => readFileSync(f)), Buffer.from(JSON.stringify([r.snap('instructor'), r.snap('operator', 'CYBER')])), Buffer.from(r.g.network!.capture())];
    const inFile = readFileSync(join(r.folderOf(), LINK_FILE), 'utf8').toLowerCase();
    expect(secrets.some((h) => inFile.includes(h.toLowerCase()))).toBe(true);
    for (const hex of secrets) {
      const key = Buffer.from(hex, 'hex');
      for (const s of shown) {
        expect(s.includes(key)).toBe(false);
        const text = s.toString('latin1');
        expect(text.toLowerCase().includes(hex.toLowerCase())).toBe(false);
        expect(text.includes(key.toString('base64').replace(/=+$/, '')) || text.includes(key.toString('base64url'))).toBe(false);
      }
    }
  });
  it('names no content of a bad key file', () => {
    const dir = folder(), file = join(dir, 'keys.json'); writeFileSync(file, 'abcdef0123456789');
    expect(() => rig({ keyFile: file })).toThrow(/missing or not valid/);
    expect(() => rig({ keyFile: file })).not.toThrow(/abcdef/);
  });
});

describe('simulation hooks', () => {
  it('puts foreign octets on the air without a trace in the counters of the ground', () => {
    const r = rig(); r.run();
    const heard: Uint8Array[] = [], end = r.g.onCltu('sim', (c) => { heard.push(c); });
    r.say(SAFE); end(); r.say(SAFE);
    expect(heard).toHaveLength(1);
    const recent = () => r.view().recent.filter((x) => x.direction === 'up'), before = [r.view().up, recent(), r.events().length];
    r.g.airUplink('sim', heard[0]);
    expect([r.view().up, recent(), r.events().length]).toEqual(before);
    expect(r.craft.log.at(-1)).toBe('bad-sequence');
    r.run(3000); // what the craft reports is a real effect
    expect(r.view('CYBER').security!.fsr).toMatchObject({ alarm: true });
    expect(r.snap('operator', 'CYBER').security!.some((e) => e.kind === 'frame_rejected')).toBe(true);
    expect(r.snap('operator', 'COMMS')).not.toHaveProperty('security');
  });
  it('lets a filter drop, change, leave and insert CADUs', () => {
    const r = rig(); r.run();
    const frames = () => r.view().down.frames, old: Uint8Array[] = [];
    const first = frames(); r.craft.idle(); expect(frames()).toBe(first + 1);
    let end = r.g.onCadu('sim', () => null); r.craft.idle(); expect(frames()).toBe(first + 1); end();
    end = r.g.onCadu('sim', (c) => { old.push(c); }); r.craft.telemetry(0, encode({ kind: 'attitude', seq: 1, utcMs: r.now(), playback: false, q: [0, 0, 0, 1], source: 2, quality: 0, sampleAgeMs: 0 })); end();
    expect(frames()).toBe(first + 2);
    end = r.g.onCadu('sim', (c) => [c, old[0]]); r.craft.idle(); end();
    expect(frames()).toBe(first + 4);
    expect(r.view().down.channels.find((c) => c.vc === 0)!.securityErrors).toBe(1);
    end = r.g.onCadu('sim', (c) => c.map((b, i) => (i > 100 && i < 700 ? b ^ 0xff : b))); r.craft.idle(); end();
    expect(r.view().down.uncorrectable).toBe(1);
  });
  it('raises the noise of the modeled radio path', () => {
    const r = rig({ radio: true });
    expect(() => r.g.linkInterference('sim', { upDb: -1 })).toThrow(/0 dB or more/);
    expect(() => r.g.linkInterference('sim', { upDb: 20, downDb: 20 })).not.toThrow();
  });
});
