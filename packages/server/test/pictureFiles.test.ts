// Pictures by CFDP, the ground side: the craft is the other end of the space link with the library's Sender.
import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Condition, Entity, bytesSource, encodePdu, messageToUser } from '@klgs/file-delivery';
import type { Pdu } from '@klgs/file-delivery';
import { OPCODE, SequenceCounter, crc32, decode, decodeFilePdu, encode, encodeFilePdu, isFilePdu } from '@klgs/mission-klsat/codec';
import type { Command, Packet } from '@klgs/mission-klsat/codec';
import type { ClientMessage, ConsolePosition, FileAction, Role } from '@klgs/mission/api';
import { Ground } from '../src/ground';
import { LinkCraft } from './linkCraft';

const fixture = JSON.parse(JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/protocol/hello-fixtures.json'), 'utf8')).find((f: { name: string }) => f.name === 'hello-sim-klsat-2').text);
const START = Date.UTC(2026, 11, 19, 6), SCID = 0x0a2, dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
const picture = (n: number, size = 5000) => Uint8Array.from({ length: size }, (_, i) => (i * 7 + n * 13 + (i >> 8)) & 0xff);

/** The craft's file side: it survives a restart of the ground, and loses its transactions in one of its own. */
class FileCraft {
  link = new LinkCraft(SCID);
  entity = FileCraft.entity();
  boot = 1;
  next = 1;
  packets = 0;
  requests: number[] = [];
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

interface RigOptions { craft?: FileCraft; t?: number; dir?: string; resume?: string; files?: boolean }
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
  let images = new Map<number, { data: Uint8Array; crc?: number }>([[1, { data: picture(1) }], [2, { data: picture(2) }]]);
  const run = (data: Uint8Array) => {
    if (isFilePdu(data)) {
      const { pdu } = decodeFilePdu(data);
      craft.heard.push(craft.entity.receive(pdu, t) ? 'taken' : 'other');
      return;
    }
    const c = decode(data) as Command;
    const image = c.opcode === OPCODE.GET_IMAGE ? images.get(c.imageId!) : undefined;
    const imageId = c.imageId!;
    let transaction = 0;
    if (image) { craft.requests.push(imageId); transaction = craft.next; }
    for (const stage of [1, 2]) craft.link.telemetry(0, encode({ kind: 'verification', seq: seq.next(9), utcMs: t, playback: false, commandId: c.commandId, stage, reason: 0, payload: stage === 2 && image && o.files !== false ? { type: 'getImageFile', imageId, transaction } : stage === 2 && c.opcode === OPCODE.LIST_IMAGES ? { type: 'list', images: [] } : { type: 'none' } }));
    if (image && o.files !== false) craft.send(imageId, t, image.data, image.crc);
  };
  craft.link.onCommand = (data) => run(data);
  craft.link.send = (b) => { if (connected) g.flightBinary('sim', b); };
  const newLink = () => ({ send: (d: any) => { if (typeof d === 'string') { const m = JSON.parse(d); texts.push(m); if (m.type === 'link_reset') g.flightText('sim', JSON.stringify(craft.link.reset(m))); return; } craft.link.receive(Uint8Array.from(d)); }, close: () => undefined });
  let link = newLink();
  const hello = structuredClone(fixture); hello.target = 'sim';
  delete hello.craft.radio;
  hello.capabilities = { ...hello.capabilities, link: { version: 1, scid: SCID } };
  delete hello.capabilities.files;
  if (o.files !== false) hello.capabilities.files = { version: 1, entity: SCID };
  const connect = () => { link = newLink(); connected = true; g.flightConnected('sim', link); g.flightText('sim', JSON.stringify(hello)); };
  connect();
  const ch = { physical: null, simulated: 50, effective: 50, source: 2, policy: 1, quality: 0, sampleAgeMs: 0 };
  const beat = () => {
    craft.link.idle();
    craft.link.telemetry(0, encode({ utcMs: t, playback: false, kind: 'housekeeping', seq: seq.next(1), mode: 1, missionElapsedS: 10, contact: 1, sun: 2, linkMode: 1, channels: Array(7).fill(ch), imageCount: 0, lastImageId: 0, captureState: 0, recorderDepth: 0, bootCount: craft.boot } as Packet));
  };
  const folderOf = () => join(dir, g.missionId);
  const snap = (position: ConsolePosition = 'FLIGHT', role: Role = 'operator') => g.snapshot(role, 0, position).view!;
  return {
    g, dir, craft, texts, folderOf, snap,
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
