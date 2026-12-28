import { describe, expect, it } from 'vitest';
import { CfdpError, Condition, MAX_RESEND_RANGES, MemoryStore, Receiver, Sender, bytesSource, decodePdu, encodePdu, messageToUser } from '../src';
import type { Pdu, ReceiverSnapshot, TransactionEvent } from '../src';
import { RangeSet } from '../src/ranges';
import { file, hex, pair } from './util';
import type { PairOptions } from './util';

it('ignores a zero-length segment without creating an island', () => {
  const ranges = new RangeSet();
  ranges.add(0, 5);
  expect(ranges.add(10, 10)).toEqual([]);
  expect(ranges.list).toEqual([{ start: 0, end: 5 }]);
});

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

const peer = { sourceId: 1n, destinationId: 2n, sequenceNumber: 1n, mode: 'acknowledged' as const, crc: false, largeFile: false, segmentationControl: false, entityIdLength: 1, sequenceLength: 1 };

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

describe('limits and restarts', () => {
  it('takes up a snapshot from before the EOF', () => {
    let lose = true;
    const p = pair({ settings: { inactivityMs: 3000 }, lose: (t) => lose && t === 'finished' });
    for (let i = 0; i < 4; i++) p.step();
    const saved = JSON.parse(JSON.stringify(p.receiver.snapshot())) as ReceiverSnapshot;
    expect(saved.eof).toBeNull();
    while (!p.log.some((s) => s.type === 'ack' && s.from === 'receiver')) p.step();
    lose = false;
    let old = Receiver.restore(saved, { store: p.store, maxFileSize: 1 << 20, settings: { segmentSize: 16, inactivityMs: 3000 } }, p.now);
    let repeats = 0;
    let now = p.now;
    while (now < p.now + 20_000 && !(p.sender.done && old.done)) {
      now += 100;
      p.sender.tick(now);
      old.tick(now);
      const down = p.sender.nextPdu(now);
      if (down) {
        if (decodePdu(down).type === 'eof') repeats++;
        old.receive(down, now);
      }
      const up = old.nextPdu(now);
      if (up) p.sender.receive(up, now);
    }
    expect(repeats).toBe(1);
    expect(p.sender.report()).toMatchObject({ state: 'done', condition: 0 });
    expect(old.report()).toMatchObject({ condition: 0, progress: 100 });
    expect(hex(p.store.bytes())).toBe(hex(p.data));
  });

  it('takes turns between repeats and new segments, and ends a file that is asked for without end', () => {
    const data = file(4096);
    const s = new Sender({ sourceId: 1n, destinationId: 2n, sequenceNumber: 1n, file: bytesSource(data), sourceName: 'a', destinationName: 'b', settings: { segmentSize: 1024 } });
    const next = () => { const b = s.nextPdu(0); return b && decodePdu(b); };
    const nak = () => s.receive({ type: 'nak', direction: 'toSender', sourceId: 1n, destinationId: 2n, sequenceNumber: 1n, entityIdLength: 1, sequenceLength: 1, mode: 'acknowledged', crc: false, largeFile: false, segmentationControl: false, scope: { start: 0, end: 4096 }, requests: [{ start: 0, end: 2048 }] }, 0);
    next(); next(); next(); // Metadata and two segments
    nak();
    const offsets = [next(), next(), next(), next()].map((p) => (p!.type === 'fileData' ? p!.offset : -1));
    expect(offsets).toEqual([0, 2048, 1024, 3072]);
    let repeated = 2048;
    let p = next();
    for (; s.report().condition === Condition.noError; p = next()) {
      if (p?.type === 'fileData') repeated += p.data.length;
      else nak();
    }
    expect(s.report().condition).toBe(Condition.nakLimit);
    expect(repeated).toBe(8 * 4096 + 262144);
    expect(p).toMatchObject({ type: 'eof', condition: Condition.nakLimit });
  });

  it('repeats an acknowledged EOF once before it declares inactivity', () => {
    const s = new Sender({ sourceId: 1n, destinationId: 2n, sequenceNumber: 1n, file: bytesSource(file(4)), sourceName: 'a', destinationName: 'b', settings: { inactivityMs: 1000 } });
    while (s.nextPdu(0));
    s.receive(encodePdu({ ...peer, direction: 'toSender', type: 'ack', directive: 'eof', condition: 0, status: 'active' }), 0);
    s.tick(1000);
    expect(decodePdu(s.nextPdu(1000)!)).toMatchObject({ type: 'eof', condition: 0 });
    expect(of(s.takeEvents(), 'fault')).toHaveLength(0);
    s.tick(2000);
    expect(of(s.takeEvents(), 'fault')[0]).toMatchObject({ condition: Condition.inactivity });
  });

  it('bounds the work of hostile NAK PDUs', () => {
    const s = new Sender({ sourceId: 1n, destinationId: 2n, sequenceNumber: 1n, file: bytesSource(file(5_000_000)), sourceName: 'a', destinationName: 'b' });
    while (s.nextPdu(0));
    const naks = 40;
    const each = 4096;
    for (let n = 0; n < naks; n++) {
      // One octet in every other segment, so that nothing merges.
      const requests = Array.from({ length: each }, (_, i) => ({ start: ((i + n) * 2048) % 4_999_000, end: (((i + n) * 2048) % 4_999_000) + 1 }));
      s.receive(encodePdu({ ...peer, direction: 'toSender', type: 'nak', scope: { start: 0, end: 5_000_000 }, requests }), 0);
    }
    expect(s.nakWork).toBeLessThanOrEqual(naks * (each + MAX_RESEND_RANGES));
    let repeats = 0;
    for (let p = s.nextPdu(0); p; p = s.nextPdu(0)) if (decodePdu(p).type === 'fileData') repeats++;
    expect(repeats).toBe(MAX_RESEND_RANGES);
  });

  it.each([
    ['throws', () => { throw new Error('EIO'); }],
    ['is short', () => file(1)],
  ])('rejects a source that %s', (_, read) => {
    const s = new Sender({ sourceId: 1n, destinationId: 2n, sequenceNumber: 1n, file: { size: 100, read }, sourceName: 'a', destinationName: 'b' });
    expect(decodePdu(s.nextPdu(0)!).type).toBe('metadata');
    expect(decodePdu(s.nextPdu(0)!)).toMatchObject({ type: 'eof', condition: Condition.filestoreRejection, fileSize: 0 });
    expect(of(s.takeEvents(), 'fault')[0]).toMatchObject({ condition: Condition.filestoreRejection });
  });

  it('starts a NAK scope where the last one ended, and asks again from zero on the timer', () => {
    const r = new Receiver({ ...peer, entityIdLength: 1, sequenceLength: 1 }, { store: new MemoryStore(), maxFileSize: 1000, settings: { nakTimeoutMs: 1000 } });
    const down = { ...peer, direction: 'toReceiver' as const };
    const data = (offset: number) => r.receive({ ...down, type: 'fileData', offset, data: file(10) }, 0);
    const naks = (ms: number) => {
      const out: Pdu[] = [];
      for (let p = r.nextPdu(ms); p; p = r.nextPdu(ms)) out.push(decodePdu(p));
      return out.filter((p) => p.type === 'nak').map((p) => ({ scope: p.scope, requests: p.requests }));
    };
    r.receive({ ...down, type: 'metadata', closureRequested: false, checksumType: 0, fileSize: 60, sourceName: 'a', destinationName: 'b', options: [] }, 0);
    data(0);
    data(20);
    r.receive({ ...down, type: 'prompt', response: 'nak' }, 0);
    expect(naks(0)).toEqual([{ scope: { start: 0, end: 30 }, requests: [{ start: 10, end: 20 }] }]);
    const saved = JSON.parse(JSON.stringify(r.snapshot())) as ReceiverSnapshot;
    expect(saved).toMatchObject({ scope: 30, asked: true });
    data(40);
    r.receive({ ...down, type: 'eof', condition: 0, checksum: 0, fileSize: 60 }, 0);
    expect(naks(0)).toEqual([{ scope: { start: 30, end: 60 }, requests: [{ start: 30, end: 40 }, { start: 50, end: 60 }] }]);
    r.tick(1000);
    expect(naks(1000)).toEqual([{ scope: { start: 0, end: 60 }, requests: [{ start: 10, end: 20 }, { start: 30, end: 40 }, { start: 50, end: 60 }] }]);
  });

  it('waits longer for the answer to a NAK by the octets that it asks for', () => {
    const asked: number[] = [], extraDelayMs = (octets: number) => { asked.push(octets); return octets * 10; };
    const r = new Receiver({ ...peer, entityIdLength: 1, sequenceLength: 1 }, { store: new MemoryStore(), maxFileSize: 1000, settings: { nakTimeoutMs: 1000, extraDelayMs } });
    const down = { ...peer, direction: 'toReceiver' as const };
    const naks = (ms: number) => { let n = 0; for (let p = r.nextPdu(ms); p; p = r.nextPdu(ms)) if (decodePdu(p).type === 'nak') n++; return n; };
    r.receive({ ...down, type: 'metadata', closureRequested: false, checksumType: 0, fileSize: 60, sourceName: 'a', destinationName: 'b', options: [] }, 0);
    r.receive({ ...down, type: 'fileData', offset: 0, data: file(10) }, 0);
    r.receive({ ...down, type: 'eof', condition: 0, checksum: 0, fileSize: 60 }, 0);
    expect(naks(0)).toBe(1); expect(asked).toEqual([50]);
    r.tick(1499); expect(naks(1499)).toBe(0);
    r.tick(1500); expect(naks(1500)).toBe(1);
  });

  it('sends no NAK after the EOF when every gap was asked for', () => {
    const r = new Receiver({ ...peer, entityIdLength: 1, sequenceLength: 1 }, { store: new MemoryStore(), maxFileSize: 1000, settings: { nakTimeoutMs: 1000 } });
    const down = { ...peer, direction: 'toReceiver' as const };
    r.receive({ ...down, type: 'fileData', offset: 10, data: file(10) }, 0);
    r.receive({ ...down, type: 'prompt', response: 'nak' }, 0);
    while (r.nextPdu(0));
    r.receive({ ...down, type: 'eof', condition: 0, checksum: 0, fileSize: 20 }, 0);
    expect(decodePdu(r.nextPdu(0)!).type).toBe('ack');
    expect(r.nextPdu(0)).toBeUndefined();
    r.tick(1000);
    expect(decodePdu(r.nextPdu(1000)!)).toMatchObject({ type: 'nak', scope: { start: 0, end: 20 } });
  });

  it.each(['discarded', 'retained'] as const)('reports the chosen file status of a cancelled reception: %s', (status) => {
    for (const by of ['sender', 'receiver'] as const) {
      const p = pair({ settings: { cancelledFileStatus: status } });
      for (let i = 0; i < 3; i++) p.step();
      (by === 'sender' ? p.sender : p.receiver).cancel(p.now);
      p.run();
      expect(of(p.events.receiver, 'finished')[0]!.fileStatus).toBe(status);
    }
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
