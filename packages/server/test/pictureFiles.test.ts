// Pictures by CFDP, the ground side: the craft is the other end of the space link with the library's Sender.
import { afterAll, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Condition, Entity, bytesSource, decodePdu, encodePdu, messageToUser } from '@klgs/file-delivery';
import type { Pdu } from '@klgs/file-delivery';
import { OPCODE, SequenceCounter, crc32, decode, decodeFilePdu, encode, encodeFilePdu, isFilePdu } from '@klgs/mission-klsat/codec';
import type { Command, Packet } from '@klgs/mission-klsat/codec';
import type { ClientMessage, ConsolePosition, FileAction, Role } from '@klgs/mission/api';
import { Ground } from '../src/ground';
import { PictureFiles, readKlim } from '../src/pictureFiles';
import { LinkCraft } from './linkCraft';

/** What the ground did with its files, in order. */
const disk = vi.hoisted(() => [] as string[]);
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>(), paths = new Map<number, string>();
  return {
    ...fs,
    openSync: (...a: Parameters<typeof fs.openSync>) => { const fd = fs.openSync(...a); paths.set(fd, String(a[0])); disk.push(`open ${a[0]}`); return fd; },
    fsyncSync: (fd: number) => { disk.push(`fsync ${paths.get(fd)}`); fs.fsyncSync(fd); },
    renameSync: (a: string, b: string) => { disk.push(`rename ${b}`); fs.renameSync(a, b); },
    rmSync: (...a: Parameters<typeof fs.rmSync>) => { disk.push(`rm ${a[0]}`); fs.rmSync(...a); },
  };
});

const fixture = JSON.parse(JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/protocol/hello-fixtures.json'), 'utf8')).find((f: { name: string }) => f.name === 'hello-sim-klsat-2').text);
const START = Date.UTC(2026, 11, 19, 6), SCID = 0x0a2, dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
const picture = (n: number, size = 5000) => Uint8Array.from({ length: size }, (_, i) => (i * 7 + n * 13 + (i >> 8)) & 0xff);

/** The craft's file side: it survives a restart of the ground, and loses its transactions in one of its own. */
class FileCraft {
  link = new LinkCraft(SCID);
  entity = FileCraft.entity();
  boot = 1;
  /** The mode in its housekeeping; 2 is awake and able to take a contact instruction. */
  mode = 1;
  next = 1;
  packets = 0;
  requests: number[] = [];
  /** The transaction of each picture: a GET_IMAGE for one that still runs gets the same number. */
  running = new Map<number, number>();
  /** While true, no PDU of the ground arrives. */
  deaf = false;
  /** The conditions of the Finished PDUs that arrived. */
  finished: number[] = [];
  live(imageId: number): number | undefined {
    const n = this.running.get(imageId), s = n === undefined ? undefined : this.entity.sender({ sourceId: BigInt(SCID), sequenceNumber: BigInt(n) });
    return s && !s.done && s.report().condition === 0 ? n : undefined;
  }
  /** PDUs that came up. */
  heard: string[] = [];
  /** Which PDUs get lost on the way down. */
  lose: (pdu: Uint8Array, n: number) => boolean = () => false;
  private sent = 0;
  static entity() { return new Entity({ id: BigInt(SCID), maxTransactions: 4, maxFileSize: 1 << 22, openStore: () => { throw new Error('the craft takes no file'); } }); }
  restart() { this.entity = FileCraft.entity(); this.boot++; }
  send(imageId: number, now: number, data: Uint8Array, crc = crc32(data)): number {
    const klim = new Uint8Array(24), v = new DataView(klim.buffer);
    klim.set([75, 76, 73, 77]); v.setBigUint64(4, BigInt(START - 1000)); v.setBigUint64(12, 9000n); v.setUint32(20, crc);
    const name = `images/${imageId}.jpg`, transaction = this.next++;
    this.running.set(imageId, transaction);
    this.entity.send({ destinationId: 1n, sequenceNumber: BigInt(transaction), entityIdLength: 2, sequenceLength: 4, file: bytesSource(data), sourceName: name, destinationName: name, options: [messageToUser(klim)] }, now);
    return transaction;
  }
  pump(now: number, most: number) {
    this.entity.tick(now);
    for (let i = 0; i < most; i++) {
      const pdu = this.entity.nextPdu(now);
      if (!pdu) return;
      if (!this.lose(pdu, this.sent++)) this.link.telemetry(2, encodeFilePdu(pdu, this.packets++, 0));
    }
  }
}

interface RigOptions { craft?: FileCraft; t?: number; dir?: string; resume?: string; files?: boolean; radio?: boolean; contact?: number; listens?: boolean }
function rig(o: RigOptions = {}) {
  const craft = o.craft ?? new FileCraft(), dir = o.dir ?? mkdtempSync(join(tmpdir(), 'klgs-files-'));
  if (!o.dir) dirs.push(dir);
  let t = o.t ?? START, connected = true;
  const g = new Ground({
    sessionsDir: dir, schedulesDir: join(__dirname, '..', 'schedules'), port: 0, hosts: [], liveSchedule: true, ootkVersion: 'test',
    now: () => t, clock: () => t, resumeSession: o.resume, random: () => 0.25,
  });
  g.startLinks();
  const seq = new SequenceCounter(), texts: any[] = [];
  /** What the craft does with GET_IMAGE; a test may change it. */
  let images = new Map<number, { data: Uint8Array; crc?: number; reject?: boolean }>([[1, { data: picture(1) }], [2, { data: picture(2) }]]);
  const run = (data: Uint8Array) => {
    if (isFilePdu(data)) {
      const { pdu } = decodeFilePdu(data);
      if (craft.deaf) return;
      const p = decodePdu(pdu);
      if (p.type === 'finished') { disk.push('finished'); craft.finished.push(p.condition); }
      craft.heard.push(craft.entity.receive(pdu, t) ? 'taken' : 'other');
      return;
    }
    const c = decode(data) as Command;
    const image = c.opcode === OPCODE.GET_IMAGE ? images.get(c.imageId!) : undefined;
    const imageId = c.imageId!;
    let transaction = 0;
    const live = image && !image.reject ? craft.live(imageId) : undefined;
    if (image && !image.reject) { craft.requests.push(imageId); transaction = live ?? craft.next; }
    for (const stage of [1, 2]) craft.link.telemetry(0, encode({ kind: 'verification', seq: seq.next(9), utcMs: t, playback: false, commandId: c.commandId, stage, reason: stage === 2 && image?.reject ? 6 : 0, payload: stage === 2 && image && !image.reject && o.files !== false ? { type: 'getImageFile', imageId, transaction } : stage === 2 && c.opcode === OPCODE.LIST_IMAGES ? { type: 'list', images: [] } : { type: 'none' } }));
    if (image && !image.reject && o.files !== false && live === undefined) craft.send(imageId, t, image.data, image.crc);
  };
  craft.link.onCommand = (data) => run(data);
  craft.link.send = (b) => { if (connected) g.flightBinary('sim', b); };
  const newLink = () => ({ send: (d: any) => { if (typeof d === 'string') { const m = JSON.parse(d); texts.push(m); if (m.type === 'link_reset') g.flightText('sim', JSON.stringify(craft.link.reset(m))); return; } craft.link.receive(Uint8Array.from(d)); }, close: () => undefined });
  let link = newLink();
  const hello = structuredClone(fixture); hello.target = 'sim';
  if (!o.radio) delete hello.craft.radio;
  hello.capabilities = { ...hello.capabilities, link: { version: 1, scid: SCID, listensAlways: o.listens === true } };
  delete hello.capabilities.files;
  if (o.files !== false) hello.capabilities.files = { version: 1, entity: SCID };
  const connect = () => { link = newLink(); connected = true; g.flightConnected('sim', link); g.flightText('sim', JSON.stringify(hello)); };
  connect();
  const ch = { physical: null, simulated: 50, effective: 50, source: 2, policy: 1, quality: 0, sampleAgeMs: 0 };
  const beat = () => {
    craft.link.idle();
    craft.link.telemetry(0, encode({ utcMs: t, playback: false, kind: 'housekeeping', seq: seq.next(1), mode: craft.mode, missionElapsedS: 10, contact: o.contact ?? 1, sun: 2, linkMode: o.radio ? 0 : 1, channels: Array(7).fill(ch), imageCount: 0, lastImageId: 0, captureState: 0, recorderDepth: 0, bootCount: craft.boot } as Packet));
  };
  const folderOf = () => join(dir, g.missionId);
  const snap = (position: ConsolePosition = 'FLIGHT', role: Role = 'operator') => g.snapshot(role, 0, position).view!;
  return {
    g, dir, craft, texts, hello, folderOf, snap,
    now: () => t,
    images: (m: typeof images) => { images = m; },
    /** Time passes; `perStep` PDUs of the craft come down in each quarter second. */
    run(ms: number, perStep = 1) {
      for (let i = 0; i < ms; i += 250) {
        t += 250;
        if (connected && i % 1000 === 0) beat();
        if (connected) craft.pump(t, perStep);
        g.networkTick();
      }
    },
    drop: () => { connected = false; craft.entity.freeze(t); g.flightClosed('sim', link, 'test'); },
    reconnect: () => { craft.entity.thaw(t); connect(); },
    say: (m: ClientMessage, position: ConsolePosition = 'PAYLOAD', role: Role = 'operator') => g.handleMessage(role, m, position),
    act: (transaction: number, action: FileAction, position: ConsolePosition = 'PAYLOAD', role: Role = 'operator') => g.handleMessage(role, { type: 'file_action', target: 'sim', transaction, action }, position),
    get(imageId: number) { expect(this.say({ type: 'command', name: 'GET_IMAGE', imageId } as ClientMessage)).toBeNull(); },
    transfers: () => snap().transfers,
    transfer: (imageId: number) => snap().transfers.filter((x) => x.imageId === imageId).at(-1)!,
    image: (imageId: number) => snap().images.find((x) => x.imageId === imageId),
    stored: (imageId: number) => { const p = join(folderOf(), 'images', 'sim', `${imageId}.jpg`); return existsSync(p) ? new Uint8Array(readFileSync(p)) : null; },
    events: () => readFileSync(join(folderOf(), 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
  };
}
/** The second segment of the first pass is lost once. */
const loseOnce = (...which: number[]) => (_: Uint8Array, n: number) => which.includes(n);

describe('pictures by CFDP', () => {
  it('pairs with "files" and brings a picture, with the capture time of the craft', () => {
    const r = rig();
    expect(r.texts.find((m) => m.type === 'paired')).toMatchObject({ link: 1, files: 1 });
    r.run(3000); r.get(1); r.run(30_000);
    expect(r.transfer(1)).toMatchObject({ transaction: 1, name: 'images/1.jpg', state: 'complete', size: 5000, received: 5000, gaps: [], nakCount: 0, condition: null, sentBy: { role: 'operator', position: 'PAYLOAD' } });
    expect(r.stored(1)).toEqual(picture(1));
    expect(r.image(1)).toMatchObject({ status: 'ok', chunksHave: 5, chunksTotal: 5, capturedUtcMs: START - 1000 });
    expect(r.events().filter((e) => e.kind === 'image_ok')).toHaveLength(1);
    // The craft got its Finished answered: nothing is open at either end.
    expect(r.craft.entity.open).toBe(0);
  });

  it('asks for lost PDUs again, the metadata too', () => {
    const r = rig();
    r.craft.lose = loseOnce(0, 2, 4);
    r.run(3000); r.get(1); r.run(60_000);
    expect(r.transfer(1)).toMatchObject({ state: 'complete', imageId: 1 });
    expect(r.transfer(1).nakCount).toBeGreaterThan(0);
    expect(r.stored(1)).toEqual(picture(1));
  });

  it.each([true, false])('goes on after the planned contact while the craft is heard, if it always listens: %s', (listens) => {
    const o: RigOptions = { listens }, r = rig(o);
    r.craft.lose = (_, n) => n === 15;
    r.images(new Map([[1, { data: picture(1, 30_000) }]]));
    r.run(3000); r.get(1); r.run(2000); expect(r.transfer(1).state).toBe('receiving');
    o.contact = 0; r.run(120_000);
    if (listens) { expect(r.transfer(1)).toMatchObject({ state: 'complete', frozen: false }); expect(r.stored(1)).toEqual(picture(1, 30_000)); }
    // Without an answer to its EOF the craft gives up.
    else expect(r.transfer(1).state).toBe('failed');
  });

  it('takes two pictures at once', () => {
    const r = rig();
    r.run(3000); r.get(1); r.get(2); r.run(60_000);
    expect(r.transfers().map((x) => [x.imageId, x.state])).toEqual([[1, 'complete'], [2, 'complete']]);
    expect([r.stored(1), r.stored(2)]).toEqual([picture(1), picture(2)]);
  });

  it('stands still without contact and goes on when it is back', () => {
    const r = rig();
    r.images(new Map([[1, { data: picture(1, 30_000) }]]));
    r.run(3000); r.get(1); r.run(5000);
    const before = r.transfer(1).received;
    expect(before).toBeGreaterThan(0);
    expect(before).toBeLessThan(30_000);
    r.drop(); r.run(20 * 60_000);
    expect(r.transfer(1)).toMatchObject({ state: 'receiving', frozen: true, received: before });
    r.reconnect(); r.run(60_000);
    expect(r.transfer(1)).toMatchObject({ state: 'complete', frozen: false });
    expect(r.stored(1)).toEqual(picture(1, 30_000));
    expect(r.craft.requests).toEqual([1]);
  });

  it('goes on after a restart of the server, with what was on the disk', () => {
    const first = rig();
    first.images(new Map([[1, { data: picture(1, 30_000) }]]));
    expect(first.say({ type: 'schedule_send' } as ClientMessage, 'FLIGHT', 'instructor')).toBeNull();
    first.run(3000); first.get(1); first.run(5000);
    const before = first.transfer(1).received;
    expect(before).toBeGreaterThan(0);
    first.craft.entity.freeze(first.now());
    first.g.close();
    const r = rig({ dir: first.dir, resume: first.g.missionId, craft: first.craft, t: first.now() + 2000 });
    r.craft.entity.thaw(r.now());
    expect(r.transfer(1)).toMatchObject({ state: 'receiving', received: before, transaction: 1 });
    r.run(90_000);
    expect(r.transfer(1)).toMatchObject({ state: 'complete' });
    expect(r.stored(1)).toEqual(picture(1, 30_000));
    expect(r.craft.requests).toEqual([1]);
  });

  it('keeps a picture with a wrong CRC-32 out', () => {
    const r = rig();
    r.images(new Map([[1, { data: picture(1), crc: 5 }]]));
    r.run(3000); r.get(1); r.run(30_000);
    expect(r.transfer(1).state).toBe('bad');
    expect(r.image(1)).toMatchObject({ status: 'bad', url: null });
    expect(r.image(1)!.detail).toContain('crc');
    expect(r.stored(1)).toBeNull();
  });

  it('asks again after a restart of the craft, a bounded number of times', () => {
    const r = rig();
    r.images(new Map([[1, { data: picture(1, 200_000) }]]));
    r.run(3000); r.get(1); r.run(3000);
    for (let i = 0; i < 4; i++) { r.craft.restart(); r.run(8000); }
    expect(r.craft.requests).toEqual([1, 1, 1]);
    expect(r.transfers().map((x) => [x.state, x.condition])).toEqual(Array(3).fill(['failed', 'spacecraftRestarted']));
    // A person asks again: it counts anew.
    r.images(new Map([[1, { data: picture(1) }]]));
    r.get(1); r.run(40_000);
    expect(r.transfer(1)).toMatchObject({ state: 'complete' });
    expect(r.stored(1)).toEqual(picture(1));
  });

  it('is canceled by a console, and the craft hears it', () => {
    const r = rig();
    r.images(new Map([[1, { data: picture(1, 30_000) }]]));
    r.run(3000); r.get(1); r.run(5000);
    expect(r.act(1, 'cancel')).toBeNull();
    r.run(30_000);
    expect(r.transfer(1)).toMatchObject({ state: 'canceled', condition: 'cancelReceived' });
    expect(r.craft.entity.open).toBe(0);
    expect(r.stored(1)).toBeNull();
    expect(r.act(1, 'cancel')).toBe('no file transfer with that number is running');
    expect(r.act(1, 'report')).toBeNull();
    expect(r.craft.requests).toEqual([1]);
  });

  it('takes a cancel of the craft', () => {
    const r = rig();
    r.images(new Map([[1, { data: picture(1, 30_000) }]]));
    r.run(3000); r.get(1); r.run(5000);
    r.craft.entity.sender({ sourceId: BigInt(SCID), sequenceNumber: 1n })!.cancel(r.now());
    r.run(30_000);
    expect(r.transfer(1)).toMatchObject({ state: 'canceled', condition: 'cancelReceived' });
    expect(r.craft.entity.open).toBe(0);
  });

  it('is held while suspended and goes on when resumed', () => {
    const r = rig();
    r.craft.lose = loseOnce(2);
    r.run(3000); r.get(1); r.run(500);
    expect(r.act(1, 'suspend')).toBeNull();
    r.run(120_000);
    expect(r.transfer(1)).toMatchObject({ state: 'receiving', suspended: true, nakCount: 0 });
    expect(r.act(1, 'resume')).toBeNull();
    r.run(60_000);
    expect(r.transfer(1)).toMatchObject({ state: 'complete', suspended: false });
  });

  it('gives file actions to PAYLOAD, FLIGHT and the instructor only', () => {
    const r = rig();
    r.images(new Map([[1, { data: picture(1, 200_000) }]]));
    r.run(3000); r.get(1); r.run(3000);
    for (const position of ['PAYLOAD', 'FLIGHT'] as ConsolePosition[]) expect(r.act(1, 'report', position)).toBeNull();
    expect(r.act(1, 'report', 'COMMS', 'instructor')).toBeNull();
    for (const position of ['COMMS', 'EPS', 'WALL'] as ConsolePosition[]) expect(r.act(1, 'cancel', position)).toEqual(expect.any(String));
    expect(r.transfer(1).state).toBe('receiving');
    expect(r.events().filter((e) => e.kind === 'file_action')).toHaveLength(3);
  });

  it('stays bounded under PDUs that are not for it and a flood of unknown transactions', () => {
    const r = rig();
    r.run(3000);
    const down = (bytes: Uint8Array) => r.craft.link.telemetry(2, encodeFilePdu(bytes, r.craft.packets++, 0));
    const base = { direction: 'toReceiver', mode: 'acknowledged', crc: false, largeFile: false, entityIdLength: 2, sequenceLength: 4, sourceId: BigInt(SCID), destinationId: 1n } as const;
    const data = (n: number, more: object = {}) => encodePdu({ ...base, sequenceNumber: BigInt(n), type: 'fileData', offset: 0, data: new Uint8Array(100), ...more } as Pdu);
    down(Uint8Array.of(1, 2, 3));
    down(data(5, { sourceId: 9n }));
    down(data(6, { destinationId: 3n }));
    down(data(7, { offset: 1 << 30 }));
    for (let n = 100; n < 400; n++) down(data(n));
    down(encodePdu({ ...base, sequenceNumber: 999n, type: 'eof', condition: Condition.noError, checksum: 0, fileSize: 10 } as Pdu));
    r.run(5000);
    expect(r.transfers().length).toBeLessThanOrEqual(8);
    expect(r.events().filter((e) => e.kind === 'invalid_packet').length).toBeGreaterThan(0);
    // The picture that is asked for then still arrives when the flood has timed out.
    r.craft.next = 5000;
    r.run(700_000);
    r.get(1); r.run(30_000);
    expect(r.transfer(1).state).toBe('complete');
  });

  it('leaves a craft without the capability as it was', () => {
    const r = rig({ files: false });
    expect(r.texts.find((m) => m.type === 'paired')).not.toHaveProperty('files');
    r.run(3000); r.get(1); r.run(5000);
    expect(r.transfers()).toEqual([]);
    r.craft.link.telemetry(2, encodeFilePdu(Uint8Array.of(1, 2, 3), 0, 0));
    expect(r.events().at(-1)).toMatchObject({ kind: 'invalid_packet' });
    expect(existsSync(join(r.folderOf(), 'files', 'sim', 'state.json'))).toBe(false);
  });
});

describe('pictures by CFDP: what can go wrong', () => {
  const big = () => new Map([[1, { data: picture(1, 30_000) }], [2, { data: picture(2) }]]);
  const state = (r: ReturnType<typeof rig>) => r.transfers().map((x) => [x.transaction, x.imageId, x.state, x.condition]);
  const parts = (r: ReturnType<typeof rig>) => readdirSync(join(r.folderOf(), 'files', 'sim')).filter((f) => f.endsWith('.part'));
  const open = (r: ReturnType<typeof rig>): number => (r.g as any).files.of('sim').entity.open;

  it.each([1, 0])('receives over a cable link of a craft that has a radio, with its contact flag at %i', (contact) => {
    const r = rig({ radio: true, contact });
    r.run(3000);
    expect((r.g as any).t.sim.radio.view().state).toBe('cable');
    r.get(1); r.run(30_000);
    expect(r.transfer(1)).toMatchObject({ state: 'complete', frozen: false });
    expect(r.craft.entity.open).toBe(0);
  });

  it('keeps a transfer canceled before its first PDU, and tells the craft', () => {
    const r = rig();
    r.run(3000); r.get(1);
    expect(r.act(1, 'cancel')).toBeNull();
    r.run(60_000);
    expect(state(r)).toEqual([[1, 1, 'canceled', 'cancelReceived']]);
    expect([r.craft.entity.open, open(r), r.stored(1)]).toEqual([0, 0, null]);
  });

  it('takes a new request in the millisecond of the cancel', () => {
    const r = rig();
    r.run(3000); r.get(1); r.act(1, 'cancel'); r.get(1); r.run(30_000);
    expect(state(r)).toEqual([[1, 1, 'complete', null]]);
  });

  it('keeps a suspended transfer open when all its data are here, until it is resumed', () => {
    const r = rig();
    r.run(3000); r.get(1); r.run(500);
    r.act(1, 'suspend'); r.run(30_000);
    expect(r.transfer(1)).toMatchObject({ state: 'receiving', suspended: true, received: 5000 });
    expect(r.act(1, 'resume')).toBeNull();
    r.run(10_000);
    expect(r.transfer(1)).toMatchObject({ state: 'complete', suspended: false });
    expect([r.craft.entity.open, open(r), parts(r)]).toEqual([0, 0, []]);
  });

  it('frees a suspended transfer, and an ended one, of a craft that restarted', () => {
    const r = rig();
    r.run(3000); r.get(1); r.run(500); r.act(1, 'suspend'); r.run(30_000);
    r.craft.deaf = true;
    r.get(2); r.run(10_000);
    expect(r.transfer(2).state).toBe('complete');
    expect(open(r)).toBe(2);
    r.craft.restart(); r.run(3000);
    expect(state(r)).toEqual([[1, 1, 'complete', null], [2, 2, 'complete', null]]);
    expect([open(r), parts(r)]).toEqual([0, []]);
  });

  it('ignores the number of a picture that is complete while this end still runs it', () => {
    const r = rig();
    r.run(3000); r.craft.deaf = true; r.get(1); r.run(10_000);
    r.get(1); r.run(5000);
    expect(state(r)).toEqual([[1, 1, 'complete', null]]);
    r.craft.deaf = false; r.run(20_000);
    expect(state(r)).toEqual([[1, 1, 'complete', null]]);
    expect([r.craft.entity.open, open(r)]).toEqual([0, 0]);
  });

  it('asks again once a canceled transfer has closed, when the craft answered with its number', () => {
    const r = rig();
    r.images(big());
    r.run(3000); r.get(1); r.run(2000);
    r.craft.deaf = true; r.act(1, 'cancel'); r.get(1);
    expect(state(r)).toEqual([[1, 1, 'canceled', 'cancelReceived']]);
    r.run(3000); r.craft.deaf = false; r.run(90_000);
    expect(state(r)).toEqual([[1, 1, 'canceled', 'cancelReceived'], [2, 1, 'complete', null]]);
    expect(r.transfers()[1]!.sentBy).toEqual({ role: 'operator', position: 'PAYLOAD' });
  });

  it('writes the picture again after a failed write, and says nothing to the craft before', () => {
    const r = rig();
    r.run(3000);
    const blocked = join(r.folderOf(), 'images', 'sim', '1.jpg');
    mkdirSync(blocked, { recursive: true });
    r.get(1); r.run(20_000);
    expect(r.transfer(1).state).toBe('receiving');
    expect(r.craft.entity.open).toBe(1);
    // Nothing half written stays for the evidence export.
    expect(readdirSync(join(blocked, '..'))).toEqual(['1.jpg']);
    rmSync(blocked, { recursive: true }); r.run(10_000);
    expect(r.transfer(1).state).toBe('complete');
    expect(r.stored(1)).toEqual(picture(1));
    expect(r.craft.entity.open).toBe(0);
  });

  it('gives a picture that can not be written up, with a filestore rejection to the craft', () => {
    const r = rig();
    r.run(3000);
    mkdirSync(join(r.folderOf(), 'images'), { recursive: true }); writeFileSync(join(r.folderOf(), 'images', 'sim'), '');
    r.get(1); r.run(90_000);
    expect(state(r)).toEqual([[1, 1, 'failed', 'filestoreRejection']]);
    expect(r.image(1)!.detail).toContain('could not be written');
    expect(r.craft.finished).toEqual([Condition.filestoreRejection]);
    expect([r.craft.entity.open, open(r), parts(r)]).toEqual([0, 0, []]);
    expect(r.events().filter((e) => e.kind === 'file_store_failed')).toHaveLength(1);
  });

  it('takes a number again that its list no longer has', () => {
    const r = rig();
    r.images(new Map(Array.from({ length: 13 }, (_, i) => [i + 1, { data: picture(i + 1, 1000) }])));
    r.run(3000);
    for (let i = 1; i <= 12; i++) { r.get(i); r.run(5000); }
    expect(r.transfers().map((x) => x.transaction)).not.toContain(1);
    r.craft.entity = FileCraft.entity(); r.craft.next = 1;
    r.get(13); r.run(10_000);
    expect(r.transfer(13)).toMatchObject({ transaction: 1, state: 'complete' });
  });

  it('ends a running transfer whose number the craft gives to another picture', () => {
    const r = rig();
    r.images(big());
    r.run(3000); r.get(1); r.run(2000);
    r.craft.entity = FileCraft.entity(); r.craft.next = 1;
    r.get(2);
    expect(r.events().filter((e) => e.kind === 'file_transfer_ended').map((e) => e.detail)).toMatchObject([{ imageId: 1, state: 'failed', condition: 'numberReused' }]);
    r.run(30_000);
    expect(state(r)).toEqual([[1, 2, 'complete', null]]);
  });

  it('releases a hold while only a file PDU waits for its confirmation', () => {
    const r = rig();
    r.craft.mode = 2;
    r.run(3000);
    expect(r.say({ type: 'contact_hold', action: 'arm', durationS: 60 }, 'FLIGHT')).toBeNull();
    r.run(3000);
    r.craft.link.telemetry = () => undefined; r.craft.link.idle = () => undefined;
    (r.g as any).sendFilePdu('sim', new Uint8Array(30));
    expect((r.g as any).t.sim.space.link.busy).toBe(true);
    expect(r.say({ type: 'contact_hold', action: 'release' }, 'FLIGHT')).toBeNull();
    expect(r.texts.filter((m) => m.type === 'contact_instruction').at(-1)).toMatchObject({ action: 'RELEASE' });
  });

  for (const [what, reject] of [['turns the request away', true], ['never names a transfer', false]] as const) {
    it(`counts an automatic request when the craft ${what}, across restarts of the server too`, () => {
      const r = rig();
      r.images(big());
      r.run(3000); r.get(1); r.run(2000);
      r.images(reject ? new Map([[1, { data: picture(1), reject: true }]]) : new Map());
      r.craft.restart(); r.run(2000);
      const saved = () => JSON.parse(readFileSync(join(r.folderOf(), 'files', 'sim', 'state.json'), 'utf8')).wanted;
      expect(saved()).toMatchObject([{ imageId: 1, retries: 2 }]);
      r.run(400_000);
      expect(r.events().filter((e) => e.kind === 'file_request_dropped')).toHaveLength(1);
      expect(saved()).toEqual([]);
    });
  }

  it('ends what runs when the craft no longer offers files', () => {
    const r = rig();
    r.images(big());
    r.run(3000); r.get(1); r.run(2000);
    r.drop(); delete r.hello.capabilities.files; r.reconnect();
    expect(state(r)).toEqual([[1, 1, 'failed', 'filesNotOffered']]);
  });

  it('takes a KLIM time that no date can hold as none', () => {
    const v = new Uint8Array(24);
    v.set([75, 76, 73, 77]); new DataView(v.buffer).setBigUint64(4, 2n ** 63n); new DataView(v.buffer).setBigUint64(12, 9000n);
    expect(readKlim(v)).toMatchObject({ utcMs: null, missionMs: 9000 });
  });

  it('logs a bad picture once', () => {
    const r = rig();
    r.images(new Map([[1, { data: picture(1), crc: 1 }]]));
    r.run(3000); r.get(1); r.run(30_000);
    expect(r.transfer(1).state).toBe('bad');
    expect(r.events().filter((e) => e.kind === 'image_bad')).toHaveLength(1);
  });

  it('has the picture on the disk before Finished goes and the part is removed, and keeps the part open meanwhile', () => {
    const r = rig();
    r.run(3000); disk.length = 0; r.get(1); r.run(30_000);
    const at = (entry: RegExp) => disk.findIndex((x) => entry.test(x));
    const synced = at(/^fsync .*1\.jpg\.tmp$/);
    expect(synced).toBeGreaterThanOrEqual(0);
    expect(at(/^rename .*1\.jpg$/)).toBeGreaterThan(synced);
    expect(at(/^finished$/)).toBeGreaterThan(at(/^rename .*1\.jpg$/));
    expect(at(/^rm .*1\.part$/)).toBeGreaterThan(at(/^rename .*1\.jpg$/));
    expect(disk.filter((x) => /^open .*1\.part$/.test(x))).toHaveLength(1);
  });

  it('shows no ended transfer as frozen or suspended', () => {
    const r = rig();
    r.images(big());
    r.run(3000); r.get(1); r.run(2000);
    r.act(1, 'suspend'); r.drop(); r.run(1000);
    expect(r.transfer(1)).toMatchObject({ frozen: true, suspended: true });
    r.act(1, 'cancel');
    expect(r.transfer(1)).toMatchObject({ state: 'canceled', frozen: false, suspended: false });
  });

  it('does not change the schedule a craft was sent when the link mode changes', () => {
    const r = rig();
    r.run(3000);
    expect((r.g as any).sendSchedule('sim')).toBe(true);
    const sent = () => (r.g as any).t.sim.scheduleSent.schedule.linkMode;
    const before = sent();
    r.drop();
    expect(r.say({ type: 'link_mode', mode: before === 'MISSION' ? 'ENGINEERING' : 'MISSION' }, 'FLIGHT', 'instructor')).toBeNull();
    expect(sent()).toBe(before);
  });
});

describe('the picture files of one craft, without a server', () => {
  /** The craft's PDUs go straight in, `n` per quarter second; 0 keeps the craft quiet. */
  function unit() {
    const dir = mkdtempSync(join(tmpdir(), 'klgs-files-')), craft = new FileCraft(), requests: number[] = [];
    dirs.push(dir);
    const s = { now: START, full: false, stored: [] as number[] };
    const files = new PictureFiles({
      dir, now: () => s.now, clock: () => s.now, event: () => undefined, contact: () => true, canSend: () => true,
      send: (_target, pdu) => craft.entity.receive(pdu, s.now),
      store: (_target, x) => {
        if (s.full) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        s.stored.push(x.imageId);
        return { computed: crc32(x.data), problem: null };
      },
      request: (_target, imageId) => { requests.push(imageId); return 'sent'; },
    } as ConstructorParameters<typeof PictureFiles>[0]);
    const sim = files.of('sim');
    craft.link = { telemetry: (_vc: number, b: Uint8Array) => sim.receive(SCID, decodeFilePdu(b).pdu) } as unknown as LinkCraft;
    const run = (ms: number, n = 2) => { for (let i = 0; i < ms; i += 250) { s.now += 250; if (n) craft.pump(s.now, n); files.tick(); } };
    sim.booted(1);
    return { s, sim, craft, requests, run, states: () => sim.transfers().map((x) => [x.transaction, x.imageId, x.state]) };
  }

  it('asks for another picture while a transfer with a gap is held', () => {
    const u = unit();
    u.craft.lose = (_pdu, n) => n === 2;
    u.craft.send(1, u.s.now, picture(1)); u.run(250); u.sim.act(1, 'suspend'); u.run(5000);
    u.sim.answered(SCID, 2, 77, null, u.s.now);
    u.run(606_000, 1);
    expect(u.requests).toEqual([2]);
  });

  it('does not ask again when the answer came late', () => {
    const u = unit();
    u.sim.answered(SCID, 1, 50, null, u.s.now); u.run(2000, 0); u.sim.booted(2); u.run(63_000, 0);
    expect(u.requests).toEqual([1]);
    u.craft.next = 60;
    u.sim.answered(SCID, 1, u.craft.send(1, u.s.now, picture(1)), null, u.s.now);
    u.run(90_000);
    expect(u.requests).toEqual([1]);
    expect(u.states().at(-1)).toEqual([60, 1, 'complete']);
  });

  it('ends a request to the craft before when another takes the link', () => {
    const u = unit();
    u.sim.answered(SCID + 1, 1, 1, null, u.s.now); u.run(1000, 0);
    u.sim.craft(SCID);
    expect(u.states()).toEqual([[1, 1, 'failed']]);
    u.sim.answered(SCID, 1, 1, null, u.s.now); u.craft.send(1, u.s.now, picture(1)); u.run(10_000);
    expect([u.states(), u.s.stored, u.craft.entity.open]).toEqual([[[1, 1, 'complete']], [1], 0]);
  });

  it('still writes a picture that is all here when the craft comes back without files', () => {
    const u = unit();
    u.s.full = true;
    u.craft.send(1, u.s.now, picture(1)); u.run(10_000);
    u.sim.noFiles(); u.run(1000, 0);
    u.s.full = false; u.run(10_000, 0);
    expect([u.states(), u.s.stored]).toEqual([[[1, 1, 'complete']], [1]]);
  });
});
