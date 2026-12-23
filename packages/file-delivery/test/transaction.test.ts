import { describe, expect, it } from 'vitest';
import { CfdpError, Condition, MemoryStore, Receiver, Sender, bytesSource, decodePdu, messageToUser } from '../src';
import type { Pdu, TransactionEvent } from '../src';
import { file, hex, pair } from './util';
import type { PairOptions } from './util';

const of = <T extends TransactionEvent['type']>(events: TransactionEvent[], type: T) => events.filter((e): e is Extract<TransactionEvent, { type: T }> => e.type === type);
const delivered = (p: ReturnType<typeof pair>) => {
  expect(hex(p.store.bytes())).toBe(hex(p.data));
  expect(of(p.events.sender, 'finished')).toEqual([{ type: 'finished', condition: 0, delivery: 'complete', fileStatus: 'retained' }]);
  expect(of(p.events.receiver, 'finished')).toHaveLength(1);
  expect(p.sender.done).toBe(true);
  expect(p.receiver.done).toBe(true);
};
const run = (o?: PairOptions, ms?: number) => { const p = pair(o); p.run(ms); return p; };
const always = (type: string, from?: string): PairOptions['lose'] => (t, f) => t === type && (!from || f === from);
const sent = (p: ReturnType<typeof pair>, type: string, from: string) => p.log.filter((s) => s.type === type && s.from === from).length;

describe('class 2', () => {
  it('delivers a file with its metadata and messages', () => {
    const p = run({ request: { options: [messageToUser(file(4))] } });
    delivered(p);
    expect(of(p.events.receiver, 'metadata')[0]).toMatchObject({ fileSize: 100, sourceName: 'a', destinationName: 'b', options: [{ type: 2 }] });
    expect(of(p.events.receiver, 'segment').reduce((n, s) => n + s.length, 0)).toBe(100);
    expect(sent(p, 'nak', 'receiver')).toBe(0);
  });

  it('delivers an empty file, a CRC link and the null checksum', () => {
    delivered(run({ data: file(0) }));
    delivered(run({ request: { crc: true, checksumType: 15 } }));
  });

  it('asks for lost data after the EOF and for lost Metadata', () => {
    const p = run({ lose: (t, _, n) => (t === 'fileData' && n === 2) || (t === 'metadata' && n === 0) });
    delivered(p);
    const nak = decodePdu(p.log.find((s) => s.type === 'nak')!.bytes);
    expect(nak).toMatchObject({ scope: { start: 0, end: 100 }, requests: [{ start: 0, end: 0 }, { start: 32, end: 48 }] });
  });

  it('splits a long NAK list, each scope starting where the last ended', () => {
    const p = run({ data: file(400), settings: { maxPduSize: 64 }, lose: (t, _, n) => t === 'fileData' && n < 24 && n % 2 === 0 });
    delivered(p);
    const naks = p.log.filter((s) => s.type === 'nak').map((s) => decodePdu(s.bytes) as Extract<Pdu, { type: 'nak' }>);
    expect(naks.length).toBeGreaterThan(1);
    expect(p.log.filter((s) => s.type === 'nak').every((s) => s.bytes.length <= 64)).toBe(true);
    for (let i = 1; i < naks.length; i++) expect(naks[i]!.scope.start).toBe(naks[i - 1]!.scope.end);
    expect(naks.at(-1)!.scope.end).toBe(400);
  });

  it('repeats EOF and Finished until they are acknowledged', () => {
    const p = run({ lose: (t, f, n) => n < 2 && (t === 'eof' || t === 'finished' || (t === 'ack' && f === 'sender')) });
    delivered(p);
    expect(sent(p, 'eof', 'sender')).toBe(3);
    expect(sent(p, 'finished', 'receiver')).toBeGreaterThan(2);
  });

  it('gives up at the positive ACK limit, then abandons', () => {
    const p = run({ lose: (_, f) => f === 'receiver' });
    expect(of(p.events.sender, 'fault').map((f) => f.condition)).toEqual([Condition.positiveAckLimit, Condition.positiveAckLimit]);
    expect(of(p.events.sender, 'abandoned')).toHaveLength(1);
    // 6 EOF and 6 EOF (cancel).
    expect(sent(p, 'eof', 'sender')).toBe(12);
  });

  it('declares a NAK limit when nothing new arrives', () => {
    const p = run({ lose: (t, _, n) => t === 'fileData' && (n === 1 || n >= 7) });
    expect(of(p.events.receiver, 'fault')[0]!.condition).toBe(Condition.nakLimit);
    expect(of(p.events.sender, 'finished')[0]).toMatchObject({ condition: Condition.nakLimit, delivery: 'incomplete' });
    expect(p.receiver.done).toBe(true);
  });

  it('declares inactivity, on time in contact only', () => {
    const p = pair({ settings: { inactivityMs: 2000 } });
    for (let i = 0; i < 4; i++) p.step();
    p.receiver.freeze(p.now);
    p.receiver.tick(p.now + 100_000);
    p.receiver.thaw(p.now + 100_000);
    p.receiver.tick(p.now + 101_000);
    expect(of(p.receiver.takeEvents(), 'fault')).toEqual([]);
    p.receiver.tick(p.now + 103_000);
    expect(of(p.receiver.takeEvents(), 'fault')[0]!.condition).toBe(Condition.inactivity);
  });

  it('fails the checksum when the file is not the one the EOF speaks of', () => {
    let reads = 0;
    const data = file(100);
    const p = run({ data, request: { file: { size: 100, read: (o, n) => data.subarray(o, o + n).map((x) => (reads++ === 100 ? x ^ 1 : x)) } }, lose: (t, _, n) => t === 'fileData' && n === 0 });
    expect(of(p.events.receiver, 'fault')[0]!.condition).toBe(Condition.fileChecksumFailure);
    expect(of(p.events.sender, 'finished')[0]).toMatchObject({ condition: Condition.fileChecksumFailure, delivery: 'incomplete', fileStatus: 'discarded' });
  });

  it('keeps the file when the checksum fault is ignored', () => {
    const data = file(20);
    let reads = 0;
    const p = run({ data, settings: { faultHandlers: { [Condition.fileChecksumFailure]: 'ignore' } }, request: { file: { size: 20, read: (o, n) => data.subarray(o, o + n).map((x) => (reads++ === 20 ? x ^ 1 : x)) } }, lose: (t, _, n) => t === 'fileData' && n === 0 });
    expect(of(p.events.receiver, 'fault')).toEqual([{ type: 'fault', condition: Condition.fileChecksumFailure, handler: 'ignore' }]);
    expect(of(p.events.sender, 'finished')[0]).toMatchObject({ condition: 0, delivery: 'incomplete', fileStatus: 'retained' });
  });

  it('uses the modular checksum when the wanted type is not available, and says so at the receiver', () => {
    const p = run({ request: { checksumType: 2 } });
    delivered(p);
    expect(of(p.events.sender, 'fault')).toEqual([{ type: 'fault', condition: 11, handler: 'ignore' }]);
    const r = new Receiver({ ...p.receiver.id, destinationId: 1n, mode: 'acknowledged', crc: false, largeFile: false, entityIdLength: 1, sequenceLength: 1 }, { store: new MemoryStore(), maxFileSize: 10 });
    const h = { direction: 'toReceiver', mode: 'acknowledged', crc: false, largeFile: false, segmentationControl: false, sourceId: 0xa1n, sequenceNumber: 7n, destinationId: 1n } as const;
    r.receive({ ...h, type: 'metadata', closureRequested: false, checksumType: 9, fileSize: 1, sourceName: '', destinationName: '', options: [] }, 0);
    r.receive({ ...h, type: 'fileData', offset: 0, data: file(1) }, 0);
    r.receive({ ...h, type: 'eof', condition: 0, checksum: 1234, fileSize: 1 }, 0);
    expect(of(r.takeEvents(), 'finished')[0]).toMatchObject({ condition: Condition.unsupportedChecksumType, delivery: 'complete' });
  });

  it('counts repeated and overlapping segments once', () => {
    const store = new MemoryStore();
    const data = file(30);
    const h = { direction: 'toReceiver', mode: 'acknowledged', crc: false, largeFile: false, segmentationControl: false, sourceId: 5n, sequenceNumber: 1n, destinationId: 1n, entityIdLength: 1, sequenceLength: 1 } as const;
    const r = new Receiver(h, { store, maxFileSize: 100 });
    r.receive({ ...h, type: 'metadata', closureRequested: false, checksumType: 0, fileSize: 30, sourceName: '', destinationName: '', options: [] }, 0);
    for (const [a, b] of [[20, 30], [0, 8], [20, 30], [5, 25], [0, 30]] as const) r.receive({ ...h, type: 'fileData', offset: a, data: data.subarray(a, b) }, 0);
    let sum = 0;
    for (let i = 0; i < 30; i++) sum = (sum + data[i]! * 2 ** (8 * (3 - (i % 4)))) % 2 ** 32;
    r.receive({ ...h, type: 'eof', condition: 0, checksum: sum, fileSize: 30 }, 0);
    expect(of(r.takeEvents(), 'finished')[0]).toMatchObject({ condition: 0, delivery: 'complete' });
    expect(hex(store.bytes())).toBe(hex(data));
  });

  it('declares a file size error for data beyond the EOF size', () => {
    const h = { direction: 'toReceiver', mode: 'acknowledged', crc: false, largeFile: false, segmentationControl: false, sourceId: 5n, sequenceNumber: 1n, destinationId: 1n, entityIdLength: 1, sequenceLength: 1 } as const;
    for (const dataFirst of [true, false]) {
      const r = new Receiver(h, { store: new MemoryStore(), maxFileSize: 100 });
      const d: Pdu = { ...h, type: 'fileData', offset: 8, data: file(8) };
      const e: Pdu = { ...h, type: 'eof', condition: 0, checksum: 0, fileSize: 10 };
      for (const p of dataFirst ? [d, e] : [e, d]) r.receive(p, 0);
      expect(of(r.takeEvents(), 'fault')[0]!.condition).toBe(Condition.fileSizeError);
    }
  });

  it('refuses a file above the limit without storing it, and holds a bounded number of pieces', () => {
    const p = run({ maxFileSize: 50 });
    expect(of(p.events.sender, 'finished')[0]).toMatchObject({ condition: Condition.filestoreRejection, fileStatus: 'rejected' });
    expect(p.store.bytes()).toHaveLength(0);
    const h = { direction: 'toReceiver', mode: 'acknowledged', crc: false, largeFile: false, segmentationControl: false, sourceId: 5n, sequenceNumber: 1n, destinationId: 1n, entityIdLength: 1, sequenceLength: 1 } as const;
    const r = new Receiver(h, { store: new MemoryStore(), maxFileSize: 1000, maxRanges: 3 });
    for (let at = 0; at < 100; at += 2) r.receive({ ...h, type: 'fileData', offset: at, data: file(1) }, 0);
    expect(r.ranges).toHaveLength(3);
  });

  it('takes a store that fails as a filestore rejection', () => {
    const h = { direction: 'toReceiver', mode: 'acknowledged', crc: false, largeFile: false, segmentationControl: false, sourceId: 5n, sequenceNumber: 1n, destinationId: 1n, entityIdLength: 1, sequenceLength: 1 } as const;
    const r = new Receiver(h, { store: { write: () => { throw new Error('full'); } }, maxFileSize: 100 });
    r.receive({ ...h, type: 'fileData', offset: 0, data: file(8) }, 0);
    expect(of(r.takeEvents(), 'fault')[0]!.condition).toBe(Condition.filestoreRejection);
  });

  it('acknowledges late EOF and Finished PDUs after the end', () => {
    const p = run();
    for (const [type, from] of [['eof', 'sender'], ['finished', 'receiver']] as const) {
      const late = p.log.find((s) => s.type === type && s.from === from)!.bytes;
      const to = from === 'sender' ? p.receiver : p.sender;
      to.receive(late, p.now);
      expect(decodePdu(to.nextPdu(p.now)!)).toMatchObject({ type: 'ack', directive: type, status: 'terminated' });
      expect(to.takeEvents()).toEqual([]);
    }
  });

  it('cancels from the sender and from the receiver', () => {
    const a = pair({ data: file(200) });
    for (let i = 0; i < 4; i++) a.step();
    a.sender.cancel(a.now);
    a.run();
    expect(of(a.events.receiver, 'finished')[0]).toMatchObject({ condition: Condition.cancelReceived, delivery: 'incomplete' });
    expect(of(a.events.sender, 'finished')[0]!.condition).toBe(Condition.cancelReceived);
    expect(decodePdu(a.log.find((s) => s.type === 'eof')!.bytes)).toMatchObject({ fileSize: 48, faultLocation: 0xa1n });
    expect(sent(a, 'finished', 'receiver')).toBe(0);

    const b = pair({ data: file(200) });
    for (let i = 0; i < 4; i++) b.step();
    b.receiver.cancel(b.now);
    b.run();
    expect(of(b.events.sender, 'finished')[0]!.condition).toBe(Condition.cancelReceived);
    expect(b.receiver.done && b.sender.done).toBe(true);
  });

  it('sends nothing while suspended and goes on when resumed', () => {
    const p = pair();
    for (let i = 0; i < 3; i++) p.step();
    p.sender.suspend(p.now);
    p.receiver.suspend(p.now);
    const before = p.log.length;
    p.run(100_000);
    expect(p.log).toHaveLength(before);
    p.sender.resume(p.now);
    p.receiver.resume(p.now);
    p.run();
    delivered(p);
    expect(of(p.events.sender, 'suspended')).toHaveLength(1);
    expect(of(p.events.sender, 'resumed')).toHaveLength(1);
  });

  it('can suspend on a fault', () => {
    const p = run({ settings: { faultHandlers: { [Condition.positiveAckLimit]: 'suspend' } }, lose: (_, f) => f === 'receiver' });
    expect(p.sender.report()).toMatchObject({ state: 'active', suspended: true });
    expect(of(p.events.sender, 'suspended')[0]!.condition).toBe(Condition.positiveAckLimit);
  });

  it('does not run timers or send while frozen', () => {
    const p = pair();
    for (let i = 0; i < 8; i++) p.step();
    p.sender.freeze(p.now);
    p.receiver.freeze(p.now);
    p.run(700_000);
    p.sender.thaw(p.now);
    p.receiver.thaw(p.now);
    p.run();
    delivered(p);
    expect(of(p.events.sender, 'fault')).toEqual([]);
    expect(sent(p, 'eof', 'sender')).toBe(1);
  });

  it('answers prompts before the EOF', () => {
    const p = pair({ data: file(200), lose: (t, _, n) => t === 'fileData' && n === 0 });
    for (let i = 0; i < 4; i++) p.step();
    p.sender.prompt('keepAlive');
    p.step();
    p.sender.prompt('nak');
    p.run();
    delivered(p);
    expect(of(p.events.sender, 'keepAlive')).toHaveLength(1);
    const first = decodePdu(p.log.find((s) => s.type === 'nak')!.bytes);
    expect(first).toMatchObject({ requests: [{ start: 0, end: 16 }] });
  });
});

describe('class 1', () => {
  it('sends once, with no answer unless closure was asked for', () => {
    const p = run({ request: { acknowledged: false } });
    delivered({ ...p, events: { ...p.events, sender: p.events.sender.map((e) => (e.type === 'finished' ? { ...e, fileStatus: 'retained' as const } : e)) }, receiver: p.receiver });
    expect(p.log.every((s) => s.from === 'sender')).toBe(true);
    const c = run({ request: { acknowledged: false, closureRequested: true } });
    delivered(c);
    expect(sent(c, 'finished', 'receiver')).toBe(1);
  });

  it('reaches the check limit when data or the Finished PDU is missing', () => {
    const p = run({ request: { acknowledged: false, closureRequested: true }, lose: (t, _, n) => t === 'fileData' && n === 0 });
    expect(of(p.events.receiver, 'fault')[0]!.condition).toBe(Condition.checkLimit);
    expect(of(p.events.sender, 'finished')[0]!.condition).toBe(Condition.checkLimit);
    const s = run({ request: { acknowledged: false, closureRequested: true }, lose: always('finished') });
    expect(of(s.events.sender, 'fault')[0]!.condition).toBe(Condition.checkLimit);
  });
});

describe('arguments', () => {
  it('are checked at once', () => {
    const make = (o: object) => new Sender({ sourceId: 1n, destinationId: 2n, sequenceNumber: 1n, file: bytesSource(file(1)), sourceName: '', destinationName: '', ...o });
    expect(() => make({ sourceName: 'x'.repeat(256) })).toThrow(CfdpError);
    expect(() => make({ file: { size: 1.5, read: () => file(1) } })).toThrow(CfdpError);
    expect(() => make({ settings: { segmentSize: 0 } })).toThrow(CfdpError);
  });
});
