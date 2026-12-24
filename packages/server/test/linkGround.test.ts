import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPCODE, SequenceCounter, decode, encode } from '@klgs/mission-klsat/codec';
import type { Command, Packet } from '@klgs/mission-klsat/codec';
import type { ClientMessage, ConsolePosition, Role } from '@klgs/mission/api';
import { KeyStore, decodeEp, exportSecretKeyFile, trainingKeyFileFor } from '@klgs/link-security';
import { TmSender, decodeSpacePacket } from '@klgs/link-frames';
import { commandNetwork } from '../src/commandNetwork';
import { startServer } from '../src/app';
import { Ground } from '../src/ground';
import { LINK_FOLDER, LinkStore, linkFileName } from '../src/linkFile';
import { TM_FRAME_LENGTH, encodeDownlink } from '../src/spaceLink';
import { LinkCraft } from './linkCraft';

const fixture = JSON.parse(JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/protocol/hello-fixtures.json'), 'utf8')).find((f: { name: string }) => f.name === 'hello-sim-klsat-2').text);
const START = Date.UTC(2026, 11, 19, 6), SCID = 0x0a2, dirs: string[] = [];
const folder = () => { const d = mkdtempSync(join(tmpdir(), 'klgs-link-')); dirs.push(d); return d; };
afterAll(() => {
  const left = dirs.filter((d) => { try { rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); return false; } catch { return true; } });
  expect(left).toEqual([]);
});
const PING = { type: 'command', name: 'PING' } as ClientMessage, SAFE = { type: 'command', name: 'SET_MODE', mode: 0, confirmed: true } as ClientMessage;

interface RigOptions { framed?: boolean; network?: boolean; radio?: boolean; dir?: string; resume?: string; craft?: LinkCraft; t?: number; keyFile?: string; target?: 'sim' | 'phone'; fresh?: boolean; diskFull?: boolean }
function rig(o: RigOptions = {}) {
  const target = o.target ?? 'sim', framed = o.framed ?? true, dir = o.dir ?? folder();
  let t = o.t ?? START, wall = 0;
  const g = new Ground({
    sessionsDir: dir, schedulesDir: join(__dirname, '..', 'schedules'), port: 0, hosts: [], liveSchedule: true, ootkVersion: 'test',
    now: () => t + wall, clock: () => t, network: o.network ? commandNetwork() : undefined, resumeSession: o.resume, newSession: o.fresh, random: () => 0.25, linkKeyFile: o.keyFile,
  });
  // What the server does once it listens.
  if (o.diskFull) mkdirSync(join(dir, LINK_FOLDER, `${LINK_FILE}.tmp`, 'x'), { recursive: true });
  g.startLinks();
  const craft = o.craft ?? new LinkCraft(SCID), seq = new SequenceCounter();
  const texts: any[] = [], raw: Uint8Array[] = [], ran: Command[] = [], plain: Command[] = [];
  let connected = true, answers = true;
  const answer = (c: Command, send: (b: Uint8Array) => void) => {
    if (!answers) return;
    for (const stage of [1, 2]) send(encode({ kind: 'verification', seq: seq.next(9), utcMs: t, playback: false, commandId: c.commandId, stage, reason: 0, payload: c.opcode === OPCODE.LIST_IMAGES && stage === 2 ? { type: 'list', images: [] } : { type: 'none' } }));
  };
  craft.onCommand = (data) => { const c = decode(data) as Command; ran.push(c); answer(c, (b) => craft.telemetry(0, b)); };
  craft.send = (b) => { if (connected) g.flightBinary(target, b); };
  // The phone ignores the message.
  let resets: 'answered' | 'answer lost' | 'ignored' = target === 'sim' ? 'answered' : 'ignored', closed = 0;
  const newLink = () => ({
    send: (d: any) => {
      if (typeof d === 'string') { const m = JSON.parse(d); texts.push(m); if (m.type === 'link_reset' && resets !== 'ignored') { const a = craft.reset(m); if (resets === 'answered') g.flightText(target, JSON.stringify(a)); } return; }
      const bytes = Uint8Array.from(d); raw.push(bytes);
      if (bytes[0] === 0xeb) craft.receive(bytes);
      else { const c = decode(bytes) as Command; plain.push(c); answer(c, (b) => g.flightBinary(target, b)); }
    }, close: () => { closed++; },
  });
  const link = newLink();
  const hello = structuredClone(fixture); hello.target = target;
  if (!o.radio) delete hello.craft.radio;
  if (framed) hello.capabilities = { ...hello.capabilities, link: { version: 1, scid: SCID } };
  const connect = (l = link) => { connected = true; g.flightConnected(target, l); g.flightText(target, JSON.stringify(hello)); };
  connect();
  const ch = { physical: null, simulated: 50, effective: 50, source: 2, policy: 1, quality: 0, sampleAgeMs: 0 };
  const hk = (): Packet => ({ utcMs: t, playback: false, kind: 'housekeeping', seq: seq.next(1), mode: 1, missionElapsedS: 10, contact: 1, sun: 2, linkMode: 1, channels: Array(7).fill(ch), imageCount: 0, lastImageId: 0, captureState: 0, recorderDepth: 0, bootCount: 1 }) as Packet;
  const beat = () => { if (!connected) return; if (texts.filter((m) => m.type === 'paired').at(-1)?.link) { craft.idle(); craft.telemetry(0, encode(hk())); } else g.flightBinary(target, encode(hk())); };
  const say = (m: ClientMessage, position: ConsolePosition = 'FLIGHT', role: Role = 'operator') => g.handleMessage(role, m, position);
  const snap = (role: Role = 'operator', position: ConsolePosition = 'FLIGHT') => g.snapshot(role, 0, position);
  const folderOf = () => join(dir, g.missionId);
  const r = {
    g, dir, craft, texts, raw, plain, say, snap, connect, folderOf,
    now: () => t,
    /** Sets the wall clock of the computer to another time. */
    setClock: (ms: number) => { wall = ms; },
    ran: () => ran.filter((c) => c.opcode !== OPCODE.LIST_IMAGES),
    run: (ms = 2000) => { for (let i = 0; i < ms; i += 250) { t += 250; if (i % 1000 === 0) beat(); g.networkTick(); } },
    reconnect: () => { connect(newLink()); },
    drop: () => { connected = false; g.flightClosed(target, link, 'test'); },
    resets: (how: typeof resets) => { resets = how; }, closed: () => closed, hello: (more: object) => g.flightText(target, JSON.stringify({ ...hello, ...more })),
    quiet: (on: boolean) => { answers = !on; },
    view: (position: ConsolePosition = 'FLIGHT', role: Role = 'operator') => snap(role, position).links![target]!,
    last: () => snap('instructor').view!.commands.at(-1)! as any,
    commands: () => snap('instructor').view!.commands as any[],
    events: () => readFileSync(join(folderOf(), 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
    security: (procedure: string, more: object = {}, position: ConsolePosition = 'CYBER', role: Role = 'operator') => say({ type: 'linkSecurity', target, procedure, ...more } as ClientMessage, position, role),
    cop1: (directive: string, more: object = {}, position: ConsolePosition = 'COMMS', role: Role = 'operator') => say({ type: 'cop1', target, directive, ...more } as ClientMessage, position, role),
  };
  return r;
}
const LINK_FILE = linkFileName('sim', SCID);
const secrets = (r: { dir: string }) => join(r.dir, LINK_FOLDER);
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
    expect(readdirSync(secrets(r))).toEqual([]);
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
  it('keeps a queued command until the service runs again, and sends SAFE from the queue without it', () => {
    const r = rig(); r.run(3000); expect(r.cop1('terminate')).toBeNull(); r.run();
    const add = (command: ClientMessage) => r.say({ type: 'command_queue', action: 'add', command } as ClientMessage);
    const tick = (ms = 3000) => { r.g.queueTick(); r.run(ms); r.g.queueTick(); };
    const queued = () => r.ran().map((c) => c.opcode);
    expect(add(PING)).toBeNull(); tick();
    expect(r.g.snapshot('operator', 0, 'FLIGHT').view!.commandQueue).toMatchObject({ paused: null, waitingFor: expect.stringMatching(/service is not active/u), entries: [{ name: 'PING', state: 'queued' }] });
    expect(queued()).toEqual([]);
    expect(r.cop1('init-ad-clcw')).toBeNull(); r.run(3000); tick();
    expect(r.g.snapshot('operator', 0, 'FLIGHT').view!.commandQueue).toMatchObject({ paused: null, entries: [] }); expect(queued()).toEqual([OPCODE.PING]);
    r.cop1('terminate'); r.run(); expect(add(SAFE)).toBeNull(); tick();
    expect(r.g.snapshot('operator', 0, 'FLIGHT').view!.commandQueue).toMatchObject({ paused: null, entries: [] }); expect(queued()).toEqual([OPCODE.PING, OPCODE.SET_MODE]);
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
  it('starts with damaged files, says so, and resynchronizes the simulator by itself', () => {
    const a = rig(); a.run(); schedule(a); a.say(SAFE); a.say(PING); a.run(); a.g.close();
    for (const f of [LINK_FILE, `${LINK_FILE}.bak`]) writeFileSync(join(secrets(a), f), '{"keys":"secret-text');
    const b = rig({ dir: a.dir, resume: a.g.missionId, craft: a.craft, t: a.now() }); b.run(3000);
    expect(JSON.stringify(b.snap('operator', 'CYBER'))).toMatch(/are damaged/);
    expect(b.texts.map((m) => m.type).slice(0, 2)).toEqual(['link_reset', 'paired']);
    expect(b.say(PING)).toBeNull(); b.run(3000); expect(newest(b, 'PING')).toMatchObject({ link: { state: 'confirmed' } });
    b.texts.splice(0, 1);
    expect(JSON.stringify(b.events())).not.toContain('secret-text');
    expect(b.say({ type: 'link_reset', target: 'sim' })).toBeTruthy();
    expect(b.texts.some((m) => m.type === 'link_reset')).toBe(false);
    expect(b.say({ type: 'link_reset', target: 'sim' }, 'FLIGHT', 'instructor')).toBeNull();
    const message = b.texts.find((m) => m.type === 'link_reset');
    expect(Object.keys(message).sort()).toEqual(['keys', 'tcNumbersFrom', 'type']);
    b.run(3000);
    expect(JSON.stringify(b.snap())).not.toContain('link_reset');
    expect(b.say(SAFE)).toBeNull(); expect(b.say(PING)).toBeNull(); b.run();
    expect(b.ran().map((c) => c.opcode)).toEqual([OPCODE.PING, OPCODE.SET_MODE, OPCODE.PING]);
  });
});

describe('the file of the link', () => {
  const file = (r: ReturnType<typeof rig>) => join(secrets(r), LINK_FILE);
  it.each(['{}', '[]', 'null', '', '{"scid":162,"keys":"x","security":{},"link":{"open":[]}}'])('starts with the content %s and gets new keys', (content) => {
    const a = rig(); a.run(); schedule(a); a.g.close();
    writeFileSync(file(a), content); writeFileSync(`${file(a)}.bak`, content);
    const b = rig({ dir: a.dir, resume: a.g.missionId, craft: a.craft, t: a.now() }); b.run(3000);
    expect(b.texts.filter((m) => m.type === 'link_reset')).toHaveLength(1);
    expect(b.say(SAFE)).toBeNull(); b.run(); expect(b.ran()).toHaveLength(1);
  });
  it('is one per craft', () => {
    const r = rig(); r.run();
    const mine = readFileSync(file(r), 'utf8'), hello = structuredClone(fixture);
    hello.capabilities = { ...hello.capabilities, link: { version: 1, scid: 0x0a1 } };
    r.g.flightText('sim', JSON.stringify(hello));
    expect(readdirSync(secrets(r)).filter((f) => f.endsWith('.json'))).toEqual([linkFileName('sim', 0x0a1), LINK_FILE]);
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
    const r = rig(); r.run(); for (const f of ['', '.bak', '.tmp']) { rmSync(file(r) + f, { force: true }); mkdirSync(join(file(r) + f, 'x'), { recursive: true }); }
    r.run(3000);
    r.say(PING); expect(JSON.stringify(newest(r, 'PING'))).toMatch(/not-sent.*can not store/);
    expect(r.say(PING)).toMatch(/can not store/);
    expect(r.say({ ...PING, expedited: true } as ClientMessage)).toMatch(/can not store/);
    expect(r.say(SAFE)).toBeNull(); r.run(3000);
    expect(r.ran().map((c) => c.opcode)).toEqual([OPCODE.SET_MODE]);
    expect(r.events().filter((e) => e.kind === 'link_save_failed')).toHaveLength(1);
    for (const f of ['', '.bak', '.tmp']) rmSync(file(r) + f, { recursive: true }); r.run();
    expect(r.say(PING)).toBeNull(); r.run();
    expect(r.ran().map((c) => c.opcode)).toEqual([OPCODE.SET_MODE, OPCODE.PING]);
    expect(readdirSync(secrets(r)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});

describe('keys stay in one file', () => {
  it('has none of them in states, events, messages, logs, exports or errors', () => {
    const r = rig({ network: true }), secret = (f: string) => f.startsWith(secrets(r)); r.run(3000);
    const first = exportSecretKeyFile(r.craft.sas.keys);
    r.security('change-key', { spi: 1 }); r.run(40_000); r.security('change-key', { spi: 17 }); r.run(40_000);
    expect(r.view('CYBER').security!.procedures.map((p) => p.state)).toEqual(['done', 'done']);
    const second = exportSecretKeyFile(r.craft.sas.keys);
    r.say({ type: 'link_reset', target: 'sim' }, 'FLIGHT', 'instructor'); r.run(3000);
    const prints = r.craft.sas.keys.list().filter((k) => k.state !== 'destroyed').map((k) => r.craft.sas.keys.fingerprint(k.id));
    const hidden = [...new Set([...prints, ...[first, second, exportSecretKeyFile(r.craft.sas.keys)].flatMap((t) => t.match(/[0-9a-f]{64}/gi) ?? [])])];
    expect(hidden.length).toBeGreaterThan(10);
    const evidence = r.g.exportEvidence();
    const files = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? files(join(d, f)) : [join(d, f)]));
    const all = files(r.dir);
    expect(all.filter(secret).map((f) => f.slice(secrets(r).length + 1)).sort()).toEqual([LINK_FILE, `${LINK_FILE}.bak`]);
    expect(files(evidence).some((f) => f.includes('link-secrets'))).toBe(false);
    const shown = [...all.filter((f) => !secret(f)).map((f) => readFileSync(f)), Buffer.from(JSON.stringify([r.snap('instructor'), r.snap('operator', 'CYBER')])), Buffer.from(r.g.network!.capture())];
    const inFile = readFileSync(join(secrets(r), LINK_FILE), 'utf8').toLowerCase();
    expect(hidden.some((h) => inFile.includes(h.toLowerCase()))).toBe(true);
    for (const hex of hidden) {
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
    expect(() => rig({ keyFile: file })).toThrow(/KLSAT_LINK_KEYS.*not JSON/);
    expect(() => rig({ keyFile: file })).not.toThrow(/abcdef/);
  });
});

describe('simulation hooks', () => {
  it('lends a copy of a traffic key of the simulated craft to code in the same process only', () => {
    const r = rig(); r.run(3000);
    const inUse = () => { const spi = r.view('CYBER').security!.associations.find((x) => x.inUse && x.channel === 'up VC 0 MAP 0')!.spi; return { spi, ...r.g.linkTrafficKey('sim', spi)! }; };
    const onBoard = (id: number) => r.craft.sas.keys.use(id, ['active'], (b) => b.slice());
    const first = inUse(), text = Buffer.from(first.key).toString('hex');
    expect(first.key).toEqual(onBoard(first.keyId));
    first.key.fill(0); expect(Buffer.from(inUse().key).toString('hex')).toBe(text); expect(r.say(PING)).toBeNull(); r.run(); expect(newest(r, 'PING').link.state).toBe('confirmed');
    r.security('change-key', { spi: 1 }); r.run(40_000);
    const second = inUse(); expect(second.keyId).not.toBe(first.keyId); expect(second.key).toEqual(onBoard(second.keyId)); expect(r.g.linkTrafficKey('sim', first.spi)).toBeNull();
    r.say({ type: 'link_reset', target: 'sim' }, 'FLIGHT', 'instructor'); r.run(3000);
    const third = inUse(); expect(third.keyId).not.toBe(second.keyId); expect(third.key).not.toEqual(second.key); expect(Buffer.from(third.key).toString('hex')).not.toBe(text);
    const shown = Buffer.from(JSON.stringify([r.snap('instructor'), r.snap('operator', 'CYBER'), r.events()])).toString();
    for (const hex of [text, ...[second, third].map((k) => Buffer.from(k.key).toString('hex'))]) for (const form of [hex, Buffer.from(hex, 'hex').toString('base64'), Buffer.from(hex, 'hex').toJSON().data.join()]) expect(shown).not.toContain(form);
    for (const spi of [99, 11, NaN]) expect(r.g.linkTrafficKey('sim', spi)).toBeNull();
    r.drop(); expect(r.g.linkTrafficKey('sim', third.spi)).toBeNull();
    const phone = rig({ target: 'phone' }); phone.run(3000); expect(phone.view().fop.state).toBe(1);
    for (const target of ['phone', 'sim', 'bench']) expect(phone.g.linkTrafficKey(target, 1)).toBeNull();
    expect(rig({ framed: false }).g.linkTrafficKey('sim', 1)).toBeNull();
  });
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

describe('numbers after a server that did not stop in order', () => {
  const again = (a: ReturnType<typeof rig>, more: RigOptions = {}) => rig({ dir: a.dir, fresh: true, craft: a.craft, t: a.now(), ...more });
  /** Sends SAFE and returns how many the craft took: it refuses a number that it had already. */
  const accepted = (r: ReturnType<typeof rig>) => { r.run(1000); const before = r.craft.commands.length; expect(r.say(SAFE)).toBeNull(); return r.craft.commands.length - before; };
  const full = (r: { dir: string }) => { mkdirSync(join(secrets(r), `${LINK_FILE}.tmp`, 'x'), { recursive: true }); return () => rmSync(join(secrets(r), `${LINK_FILE}.tmp`), { recursive: true }); };
  it('never repeats the number of a SAFE that could not be stored', () => {
    const a = rig(); a.run(3000); expect(accepted(a)).toBe(1);
    const b = again(a); b.run(1000); let repaired = full(b); expect(accepted(b)).toBe(1); expect(accepted(b)).toBe(1); repaired();
    const c = again(b); c.run(1000); repaired = full(c); expect(accepted(c)).toBe(1); repaired();
    const d = again(c); expect(accepted(d)).toBe(1);
  });
  it('never repeats it when the disk is full before the craft connects', () => {
    const a = rig(); a.run(3000); expect(accepted(a)).toBe(1); a.g.close();
    const link = { capabilities: { ...fixture.capabilities, link: { version: 1, scid: SCID } } };
    const b = again(a, { framed: false }), repaired = full(b); b.hello(link); expect(accepted(b)).toBe(1); repaired();
    const c = again(b, { framed: false }), fixed = full(c); c.hello(link); expect(accepted(c)).toBe(1); fixed();
    expect(accepted(again(c))).toBe(1);
  });
  it('says what the first SAFE may do when the numbers can not be written at the start, and a second one works', () => {
    const a = rig(); a.run(3000); expect(accepted(a)).toBe(1);
    const b = again(a, { diskFull: true }); expect(b.g.linkCautions).toEqual([expect.stringMatching(/may refuse the first SAFE[^]*second one works/)]);
    expect(accepted(b)).toBe(1);
    full(b)(); const c = again(b, { diskFull: true }); expect(c.g.linkCautions).toHaveLength(1); expect(accepted(c)).toBe(0); expect(accepted(c)).toBe(1);
  });
  it('uses no numbers for a start that never got to run', () => {
    const a = rig(); a.run(3000); expect(accepted(a)).toBe(1);
    const read = () => readFileSync(join(secrets(a), LINK_FILE), 'utf8'), before = read(), store = new LinkStore(a.dir);
    store.close(); expect(read()).toBe(before);
    store.start(); const after = read(); expect(after).not.toBe(before); store.start(); expect(read()).toBe(after);
  });
  it('never repeats a number when the file is damaged before the next save', () => {
    const a = rig(); a.run(3000); expect(accepted(a)).toBe(1);
    let r = again(a);
    for (let i = 0; i < 4; i++) {
      expect(accepted(r)).toBe(1);
      writeFileSync(join(secrets(r), LINK_FILE), 'x');
      r = again(r); expect(r.texts.some((m) => m.type === 'link_reset')).toBe(false);
    }
    expect(accepted(r)).toBe(1);
  });
  it('takes a command after 100 restarts without one, and an orderly stop uses no numbers', () => {
    const a = rig(); a.run(3000); expect(accepted(a)).toBe(1);
    for (let i = 0; i < 100; i++) expect(new LinkStore(a.dir).start()).toEqual([]);
    const b = again(a); b.run(3000); expect(accepted(b)).toBe(1); b.say(PING); b.run(3000); expect(newest(b, 'PING').link.state).toBe('confirmed');
    b.g.close(); const number = () => new LinkStore(a.dir).find('sim', SCID)![0].saved.security.sas.sas.find((s) => s.spi === 4)!.next, before = number();
    for (let i = 0; i < 20; i++) { const s = new LinkStore(a.dir); s.start(); s.close(); }
    expect(number()).toBe(before);
  });
});

describe('the first keys', () => {
  const master = 'c4'.repeat(32);
  const keyFile = (r: { dir: string }) => {
    const set = JSON.parse(exportSecretKeyFile(KeyStore.fromFile(trainingKeyFileFor(SCID)))), file = join(r.dir, 'keys.json');
    set.publicTraining = false; set.keys[0] = { ...set.keys[0], publicTraining: false, hex: master }; writeFileSync(file, JSON.stringify({ scid: SCID, ...set })); return file;
  };
  it('gives keys of a file to the simulated craft only', () => {
    const file = keyFile({ dir: folder() }), sim = rig({ keyFile: file }), phone = rig({ keyFile: file, target: 'phone' }); sim.run(); phone.run();
    expect(readFileSync(join(secrets(sim), LINK_FILE), 'utf8')).toContain(master);
    expect(readFileSync(join(secrets(phone), linkFileName('phone', SCID)), 'utf8')).not.toContain(master);
  });
  it('says at the start that the saved keys come from another key file, and goes on with them', () => {
    const a = rig(); a.run(3000); a.say(SAFE); a.g.close(); expect(a.g.linkCautions).toEqual([]);
    const file = keyFile(a), b = rig({ dir: a.dir, fresh: true, craft: a.craft, t: a.now(), keyFile: file });
    expect(b.g.linkCautions).toEqual([expect.stringMatching(/other first keys[^]*stay in use[^]*stop the server, move link-secrets/)]);
    expect(b.snap('operator', 'CYBER').security).toContainEqual(expect.objectContaining({ level: 'caution', text: b.g.linkCautions[0] }));
    expect(JSON.stringify([b.g.linkCautions, b.snap('instructor')])).not.toContain(master);
    b.run(3000); expect(b.say(SAFE)).toBeNull(); expect(b.ran().at(-1)).toMatchObject({ opcode: OPCODE.SET_MODE, mode: 0 });
    b.g.close(); expect(rig({ dir: a.dir, fresh: true, craft: a.craft, t: b.now() }).g.linkCautions).toEqual([]);
  });
});

describe('the copy of the file', () => {
  it.each([true, false])('is used when the file is damaged, file still there %s', (there) => {
    const a = rig(); a.run(3000); a.say(SAFE); a.say(PING); a.run(); schedule(a); a.g.close();
    if (there) writeFileSync(join(secrets(a), LINK_FILE), '{"scid":162,"keys":"x"'); else rmSync(join(secrets(a), LINK_FILE));
    writeFileSync(join(secrets(a), `${LINK_FILE}.77.tmp`), 'half');
    const copy = readFileSync(join(secrets(a), `${LINK_FILE}.bak`), 'utf8'), store = new LinkStore(a.dir), [{ saved, older }] = store.find('sim', SCID)!;
    expect(older).toBe(true); store.save('sim', saved, copy);
    // The damaged file never replaces the good copy.
    expect(readFileSync(join(secrets(a), `${LINK_FILE}.bak`), 'utf8')).toBe(copy);
    if (there) writeFileSync(join(secrets(a), LINK_FILE), 'x'); else rmSync(join(secrets(a), LINK_FILE));
    const b = rig({ dir: a.dir, resume: a.g.missionId, craft: a.craft, t: a.now() }); b.run(3000);
    expect(b.texts.some((m) => m.type === 'link_reset')).toBe(false);
    expect(JSON.stringify(b.snap('operator', 'CYBER').security)).toMatch(/copy before them/);
    expect(b.say(SAFE)).toBeNull(); expect(b.say(PING)).toBeNull(); b.run();
    expect(b.ran().map((c) => c.opcode)).toEqual([OPCODE.SET_MODE, OPCODE.PING]);
    expect(readdirSync(secrets(b)).some((f) => f.endsWith('.tmp'))).toBe(false);
  });
});

describe('a phone', () => {
  const plain = (r: ReturnType<typeof rig>, on: unknown, role: Role = 'instructor') => r.say({ type: 'link_plain', target: 'phone', on } as ClientMessage, 'FLIGHT', role);
  it('goes on with its numbers in a new session', () => {
    const a = rig({ target: 'phone' }); a.run(3000); a.say(SAFE); a.say(PING); a.run(); a.g.close();
    const b = rig({ target: 'phone', dir: a.dir, fresh: true, craft: a.craft, t: a.now() }); b.run(3000);
    expect(b.g.missionId).not.toBe(a.g.missionId);
    expect(b.texts.some((m) => m.type === 'link_reset')).toBe(false);
    expect(b.say(SAFE)).toBeNull(); expect(b.say(PING)).toBeNull(); b.run();
    expect(b.ran().map((c) => c.opcode)).toEqual([OPCODE.SET_MODE, OPCODE.PING]); expect(newest(b, 'PING')).toMatchObject({ link: { state: 'confirmed' } });
  });
  it('gets SAFE only without usable files, and everything in plain packets after the action of the instructor', () => {
    const a = rig({ target: 'phone' }); a.run(3000); a.g.close();
    const name = linkFileName('phone', SCID);
    for (const f of [name, `${name}.bak`]) writeFileSync(join(secrets(a), f), 'x');
    const b = rig({ target: 'phone', dir: a.dir, craft: a.craft, t: a.now() }); b.run(3000);
    expect(b.say(PING)).toMatch(/link_plain/); expect(b.say({ ...PING, expedited: true } as ClientMessage)).toMatch(/link_plain/);
    expect(b.view('CYBER').security!.problem).toMatch(/link_plain/);
    expect(b.say(SAFE)).toBeNull(); expect(b.ran().map((c) => c.opcode)).toEqual([OPCODE.SET_MODE]);
    expect(b.texts.some((m) => m.type === 'link_reset')).toBe(false);
    expect(plain(b, true, 'operator')).toBe('instructor only'); expect(plain(b, 'yes')).toBe('bad arguments');
    expect(plain(b, true)).toBeNull(); expect(b.closed()).toBe(1);
    expect(b.snap().targets.phone.connected).toBe(false);
    expect(b.snap().plainLinks).toEqual(['phone']);
    expect(plain(b, true)).toBeNull(); expect(b.closed()).toBe(1);
    b.reconnect(); b.run(); b.raw.length = 0;
    expect(b.snap().links).toBeUndefined(); expect(b.texts.at(-1)).not.toHaveProperty('link');
    expect(b.say(PING)).toBeNull(); expect(b.say(SAFE)).toBeNull();
    expect(b.plain.filter((c) => c.opcode !== OPCODE.LIST_IMAGES).map((c) => c.opcode)).toEqual([OPCODE.PING, OPCODE.SET_MODE]);
    expect(b.events().filter((e) => e.kind === 'link_plain').map((e) => e.detail)).toEqual([{ on: true }]);
    expect(b.snap('operator', 'CYBER').security!.some((e) => /plain packets/.test(e.text))).toBe(true);
    b.g.close();
    const c = rig({ target: 'phone', dir: a.dir, fresh: true, craft: a.craft, t: b.now() }); c.run(); expect(c.snap().plainLinks).toEqual(['phone']);
    expect(c.snap().links).toBeUndefined();
    expect(plain(c, false)).toBeNull(); c.reconnect(); c.run(); expect(c.view().scid).toBe(SCID); expect(c.snap()).not.toHaveProperty('plainLinks');
  });
  it('is not resynchronized, and the refusal names the action that helps', () => {
    const r = rig({ target: 'phone' });
    expect(r.say({ type: 'link_reset', target: 'phone' }, 'FLIGHT', 'instructor')).toMatch(/link_plain/);
  });
});

describe('commands that no console sent', () => {
  const foreign = (commandId: number) => encode({ kind: 'command', seq: 1, commandId, opcode: OPCODE.SET_MODE, mode: 1 } as Command);
  const bundle = (r: ReturnType<typeof rig>, c: object) => r.g.network!.sendBundle('sim', { payload: encode(c as Command), lifetimeMs: 20_000 }, r.now());
  it('sends SAFE with an unknown command ID while COP-1 is stopped', () => {
    const r = rig({ network: true }); r.run(3000); r.cop1('terminate'); r.run();
    bundle(r, { kind: 'command', seq: 1, commandId: 0x7000_0002, opcode: OPCODE.SET_MODE, mode: 0 }); r.run(3000);
    expect(r.ran()).toEqual([expect.objectContaining({ opcode: OPCODE.SET_MODE, mode: 0, commandId: 0x7000_0002 })]);
    expect(r.craft.commands.at(-1)!.vc).toBe(1);
  });
  it('does not treat another mode as SAFE because it has the command ID of a SAFE', () => {
    const r = rig({ network: true }); r.run(3000); r.say(SAFE); r.run(3000); r.cop1('terminate'); r.run();
    const safe = r.ran().at(-1)!; expect(safe).toMatchObject({ opcode: OPCODE.SET_MODE, mode: 0 });
    bundle(r, { ...safe, mode: 1 }); r.run(3000);
    expect(r.ran().filter((c) => c.mode === 1)).toEqual([]);
  });
  it('gives a second copy its 20 seconds from its arrival, and a command of a console its own deadline', () => {
    const r = rig({ network: true }); r.run(3000); r.say(PING); r.run(60_000); const copy = r.ran().at(-1)!;
    // The craft hears nothing, so COP-1 holds the command until its deadline.
    r.cop1('set-limit', { value: 255 }); const { receive } = r.craft; r.craft.receive = () => undefined;
    bundle(r, copy); r.run(18_000); r.craft.receive = receive; r.run(4000);
    expect(r.ran().filter((c) => c.commandId === copy.commandId)).toHaveLength(2);
    r.craft.receive = () => undefined; bundle(r, copy); r.run(24_000); r.craft.receive = receive; r.run(10_000);
    expect(r.ran().filter((c) => c.commandId === copy.commandId)).toHaveLength(2);
    // Four seconds go by in the network before this one arrives: they count.
    const inner = r.g as any, { uplink } = r.g as any, late: unknown[][] = [];
    inner.uplink = (...a: unknown[]) => { late.push(a); };
    r.say(PING); r.run(4000); expect(late).toHaveLength(1); inner.uplink = uplink;
    r.craft.receive = () => undefined; uplink.apply(r.g, late[0]); r.run(15_500); expect(r.view().fop.commands).toBe(1);
    r.run(1000); expect(r.view().fop.commands).toBe(0); r.craft.receive = receive; r.run(10_000);
    expect(r.ran().filter((c) => c.opcode === OPCODE.PING && c.commandId !== copy.commandId)).toEqual([]);
  });
  it('sends what the network delivers, also a second copy of a command that is long over', () => {
    const r = rig({ network: true }); r.run(3000);
    expect(r.g.network!.sendBundle('sim', { payload: foreign(0x7000_0001), lifetimeMs: 20_000 }, r.now())).toBe(true); r.run(3000);
    expect(r.ran()).toEqual([expect.objectContaining({ opcode: OPCODE.SET_MODE, mode: 1, commandId: 0x7000_0001 })]);
    r.say(PING); r.run(60_000); const copy = r.ran().at(-1)!; expect(copy.opcode).toBe(OPCODE.PING);
    r.g.network!.sendBundle('sim', { payload: encode(copy), lifetimeMs: 20_000 }, r.now()); r.run(3000);
    expect(r.ran().filter((c) => c.commandId === copy.commandId)).toHaveLength(2);
    expect(r.events().filter((e) => e.kind === 'uplink_outcome')).toEqual([]);
  });
});

describe('SAFE, resets and connections', () => {
  it('goes on when a program that listens to the uplink throws', () => {
    const r = rig(); r.run(3000); const heard: number[] = [];
    r.g.onCltu('sim', () => { throw new Error('its disk is full'); }); r.g.onCltu('sim', (c) => { heard.push(c.length); });
    expect(r.say(SAFE)).toBeNull(); r.run(3000); expect(r.say(PING)).toBeNull(); r.run(3000);
    expect(r.ran().map((c) => c.opcode)).toEqual([OPCODE.SET_MODE, OPCODE.PING]); expect(heard.length).toBeGreaterThan(1);
    expect(r.events().filter((e) => e.kind === 'link_listener_failed').map((e) => e.detail)).toEqual([{ text: 'its disk is full' }]);
  });
  it('sends SAFE within 5 seconds when the clock is set back an hour during a reset', () => {
    const r = rig(); r.run(3000); r.resets('ignored');
    r.say({ type: 'link_reset', target: 'sim' }, 'FLIGHT', 'instructor'); expect(r.say(SAFE)).toBeNull(); expect(r.ran()).toEqual([]);
    r.setClock(-3_600_000); r.run(5000);
    expect(r.ran()).toEqual([expect.objectContaining({ opcode: OPCODE.SET_MODE, mode: 0 })]);
  });
  it.each([false, true])('never sends a PING after its 20 seconds when the clock is set back an hour (ground network %s)', (network) => {
    const r = rig({ network }); r.run(3000); r.cop1('set-limit', { value: 255 });
    const { receive } = r.craft; r.craft.receive = () => undefined; expect(r.say(PING)).toBeNull(); r.run(1000);
    r.setClock(-3_600_000); r.run(20_000); r.craft.receive = receive; r.run(30_000);
    expect(r.ran()).toEqual([]);
  });
  it('takes nothing from a frame without protection: a forged report completes no command', () => {
    const r = rig(); r.run(3000); r.quiet(true); r.say(PING); r.run(2000); const { commandId } = newest(r, 'PING');
    const f = new TmSender({ scid: SCID, frameLength: TM_FRAME_LENGTH, fecf: true, idleVc: 7, ocf: () => new Uint8Array([1, 0, 0x20, 9]) });
    for (const vc of [3, 7]) {
      f.push(vc, encode({ kind: 'verification', seq: 1, utcMs: r.now(), playback: false, commandId, stage: 2, reason: 0, payload: { type: 'none' } } as unknown as Packet));
      for (const frame of f.flush(vc)) r.g.flightBinary('sim', encodeDownlink(frame));
    }
    expect(newest(r, 'PING').state).not.toBe('completed'); expect(r.view().clcw!.lockout).toBe(false);
    expect(r.snap('instructor').security!.filter((e: any) => e.kind === 'frame_rejected')).toHaveLength(2);
  });
  it('sends SAFE after a lost command, and the older command is unknown and stays off the air', () => {
    const r = rig(); r.run(3000);
    const { receive } = r.craft; r.craft.receive = () => undefined; r.say({ type: 'command', name: 'SET_MODE', mode: 1, confirmed: true } as ClientMessage); r.craft.receive = receive;
    expect(r.say(SAFE)).toBeNull(); r.run(15_000);
    expect(r.ran()).toEqual([expect.objectContaining({ opcode: OPCODE.SET_MODE, mode: 0 })]);
    const [first, safe] = r.commands().filter((c) => c.name === 'SET_MODE').sort((a, b) => a.commandId - b.commandId);
    expect([first.link.state, safe.link.state]).toEqual(['unknown', 'sent']);
  });
  it('repairs the link by itself when the answer to a reset got lost', () => {
    const r = rig(); r.run(3000); r.resets('answer lost');
    r.say({ type: 'link_reset', target: 'sim' }, 'FLIGHT', 'instructor'); r.run(6000); r.resets('answered'); r.run(20_000);
    expect(r.texts.filter((m) => m.type === 'link_reset')).toHaveLength(3);
    expect(r.view('CYBER').security).not.toHaveProperty('problem');
    expect(r.say(PING)).toBeNull(); r.run(); expect(newest(r, 'PING')).toMatchObject({ link: { state: 'confirmed' } });
  });
  it('ends the old link at a second hello without the capability', () => {
    const r = rig(); r.run(3000);
    const { receive } = r.craft; r.craft.receive = () => undefined; r.say(PING);
    r.hello({ capabilities: {} }); expect(newest(r, 'PING')).toMatchObject({ link: { state: 'unknown' } });
    const sent = r.raw.length; r.run(20_000); r.craft.receive = receive;
    expect(r.raw.slice(sent).filter((b) => b[0] === 0xeb)).toEqual([]);
  });
  it('does not call a command unsent when only its second copy did not go out', () => {
    const r = rig({ network: true }); r.run(3000);
    r.craft.receive = () => undefined; r.say(PING); r.run();
    const { commandId, link: { state } } = newest(r, 'PING'); expect(['sent', 'unknown']).toContain(state);
    (r.g as any).commanding.sim.transported(commandId, 'not-sent', 'later');
    expect(newest(r, 'PING').link.state).toBe(state);
    // A first refusal is final only while the network drops copies.
    for (const dropCopies of [true, false]) {
      const q = rig({ network: true }); q.run(3000); q.g.network!.setProtection({ dropCopies });
      expect(q.say(PING)).toBeNull(); q.cop1('terminate'); q.run();
      expect(newest(q, 'PING').link.state).toBe(dropCopies ? 'not-sent' : 'unknown');
    }
  });
  it('never takes a confirmation back, and sends nothing without a deadline', () => {
    const r = rig(); r.run(3000); r.say(PING); r.run();
    const id = newest(r, 'PING').commandId, inner = (r.g as any), record = inner.commanding.sim;
    for (const state of ['unknown', 'not-sent', 'sent']) record.transported(id, state, 'later');
    expect(newest(r, 'PING').link.state).toBe('confirmed');
    inner.linkDeadlines.clear();
    const space = inner.t.sim.space.link, cltus = r.raw.length;
    inner.uplinkFramed(inner.t.sim, space, { opcode: OPCODE.PING, commandId: id + 1, seq: 1 }, new Uint8Array(8), true);
    expect(r.raw).toHaveLength(cltus);
  });
  it('refuses wrong types, and texts for operators do not name the instructor', () => {
    const r = rig(); r.run(3000);
    expect(r.security('change-key', { spi: 1, keyIds: 'abc' })).toBe('bad arguments');
    expect(r.say({ ...PING, expedited: 'yes' } as unknown as ClientMessage)).toBe('bad arguments');
    expect(r.say({ type: 'link_reset', target: {} } as unknown as ClientMessage, 'FLIGHT', 'instructor')).toBe('bad arguments');
    for (const text of [r.cop1('terminate', {}, 'CAPCOM' as ConsolePosition), r.security('ping', {}, 'COMMS')]) { expect(text).toBeTruthy(); expect(text).not.toMatch(/instructor/i); }
  });
});

describe('an error that nobody expected', () => {
  it('is logged and answered, and the server goes on', async () => {
    const s = await startServer({ port: 0, devToken: 'dev', sessionsDir: folder(), broadcastMs: 50, quiet: true });
    const log: string[] = [], { error } = console; console.error = (...a: unknown[]) => { log.push(a.join(' ')); };
    const { WebSocket } = await import('ws');
    const open = (path: string) => new Promise<any>((ok, no) => { const ws = new WebSocket(`ws://127.0.0.1:${s.port}${path}`); ws.on('open', () => ok(ws)); ws.on('error', no); });
    try {
      const g = s.ground as any; g.handleMessage = () => { throw new Error('secret-text'); }; g.flightText = () => { throw new TypeError('secret-text'); };
      g.handleReplay = () => Promise.reject(new Error('secret-text'));
      const console1 = await open('/console?role=operator&pos=FLIGHT'), craft = await open('/flight?token=dev');
      const notices: string[] = []; console1.on('message', (d: Buffer) => { const m = JSON.parse(d.toString()); if (m.type === 'notice') notices.push(m.text); });
      console1.send('null'); console1.send('{"type":"poll"}'); console1.send('{"type":"replay_close"}'); craft.send(JSON.stringify({ ...fixture, target: 'sim' }));
      await expect.poll(() => log.length).toBe(3); await expect.poll(() => notices.length).toBe(2);
      expect(notices[0]).toMatch(/internal error/); expect(log.join()).toMatch(/TypeError\n +at /); expect(log.join() + notices.join()).not.toMatch(/secret-text/);
      const state = await fetch(`http://127.0.0.1:${s.port}/api/state?role=instructor`).then((x) => x.text());
      expect(state).toMatch(/internal_error/); expect(state).not.toMatch(/secret-text/);
      console1.close(); craft.close();
    } finally { console.error = error; await s.close(); }
  });
});

describe('procedure fields on a craft with frames', () => {
  const run = (r: ReturnType<typeof rig>, procedureId: string, position: ConsolePosition) => {
    expect(r.say({ type: 'proc', action: 'start', procedureId } as ClientMessage, position)).toBeNull();
    for (let i = 0; i < 20 && r.g.snapshot('operator', 0, position).view!.procedures.run!.prompt?.kind !== 'confirm'; i++) r.run(1000);
    return r.g.snapshot('operator', 0, position).view!.procedures.run!;
  };
  const fields = (r: ReturnType<typeof rig>) => (r.g as any).procTelemetry('sim').fields;

  it('reads the command link from COP-1 and the security report, and COMMS can fly its check', () => {
    const r = rig();
    r.run(3000);
    expect(fields(r)).toMatchObject({ signalLocked: true, commandLinkReady: true, commandHold: false, queuedCommands: 0, transferRunning: false, incompletePictures: 0, incompleteImageId: null, securityProblem: false, securityAssociationOk: true });
    const done = run(r, 'command-link-check', 'COMMS');
    expect(done.steps.slice(0, 8).filter((s) => s.result !== 'passed').map((s) => `${s.n} ${s.detail}`)).toEqual([]);
    r.drop();
    expect(fields(r)).toMatchObject({ signalLocked: false, commandLinkReady: false });
  });

  it('lets CYBER fly the link security check', () => {
    const r = rig();
    r.run(3000);
    const state = run(r, 'link-security-check', 'CYBER');
    expect(state.steps.filter((s) => s.result === 'passed').map((s) => s.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    // a position that does not see the link security gets nothing of the run and nothing of its report
    const cyber = { role: 'operator', position: 'CYBER' } as const;
    expect(r.g.snapshot('operator', 0, 'CYBER').view!.procedures.run).not.toBeNull();
    for (const p of ['EPS', 'ANALYSIS', 'WALL', 'FLIGHT'] as const) expect(r.g.snapshot('operator', 0, p).view!.procedures.run).toBeNull();
    expect(r.say({ type: 'proc', action: 'abort' } as ClientMessage, cyber.position)).toBeNull();
    const path = `/api/procedure-report/${state.runId}.json`;
    expect(r.g.procedureApi(path, 'operator', 'CYBER')).toHaveProperty('body'); expect(r.g.procedureApi(path, 'instructor', 'EPS')).toHaveProperty('body');
    for (const p of ['EPS', 'ANALYSIS', 'WALL'] as const) { expect(r.g.procedureApi(path, 'operator', p)).toHaveProperty('refused'); expect(JSON.stringify(r.g.snapshot('operator', 0, p))).not.toContain(state.runId); }
  });

  it('gives no security value while the craft is away, the report is old or an association does not work', () => {
    const r = rig(), names = ['securityProblem', 'securityAlarm', 'securityBadMac', 'securityBadSequence', 'securityAssociationOk', 'unknownSenders'];
    r.run(3000);
    expect(fields(rig({ framed: false })).incompletePictures).toBeNull();
    const security = (r.g as any).t.sim.space.security;
    expect(names.map((n) => fields(r)[n])).toEqual([false, false, false, false, true, 0]);
    expect(security.currentReport(-1)).toBeNull();
    const heard = new Map(security.downlink); security.downlink.clear();
    expect(fields(r).securityAssociationOk).toBe(false);
    for (const [k, x] of heard) security.downlink.set(k, x);
    expect(fields(r).securityAssociationOk).toBe(true);
    (r.g as any).security({ kind: 'unknown_sender', level: 'caution', target: 'sim', source: 'test', text: 'x' });
    expect(fields(r).unknownSenders).toBe(1);
    r.drop();
    expect(names.map((n) => fields(r)[n])).toEqual(names.map(() => null));
  });

  it('has no security value on a craft without frames', () => {
    const r = rig({ framed: false });
    r.run(3000);
    expect(fields(r)).toMatchObject({ securityProblem: null, securityAlarm: null, securityAssociationOk: null, commandLinkReady: true });
  });
});
