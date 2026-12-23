import { describe, expect, it } from 'vitest';
import { BlockReceiver, WireError, acknowledgeReport, decodeLtp, decodeSdnv, encodeLtp, encodeSdnv, missingRanges, resendMissing, splitBlock } from '../src';
import type { DataSegment, LtpSegment, ReportSegment } from '../src';
import { hex, text, unhex } from './hex';

const session = { engine: 5, number: 300 };
const block = Uint8Array.from({ length: 1000 }, (_, i) => (i * 7) & 0xff);
const split = (o = {}) => splitBlock(block, { session, maxData: 100, firstCheckpoint: 50, ...o });

describe('SDNV', () => {
  // The first four are the examples of RFC 5326 section 2.1.
  it.each([[0xabc, '953c'], [0x1234, 'a434'], [0x4234, '818434'], [0x7f, '7f'], [0, '00'], [128, '8100'], [2n ** 64n - 1n, '81ffffffffffffffff7f']])('%s', (v, h) => {
    expect(hex(encodeSdnv(v))).toBe(h);
    expect(decodeSdnv(unhex(h))).toEqual({ value: v, next: h.length / 2 });
  });
  it('refuses cut values and values above 64 bits', () => {
    for (const h of ['', '81', '82808080808080808000', '81808080808080808080808000']) expect(() => decodeSdnv(unhex(h))).toThrow(WireError);
  });
});

describe('LTP segments', () => {
  // Bytes written out by hand from RFC 5326 sections 3.1 and 3.2. Session 5, 300 is "05 822c".
  const cases: [LtpSegment, string][] = [
    [{ kind: 'data', type: 0, session, service: 1, offset: 200, data: text('ab') }, '00 05822c 00 01 8148 02 6162'],
    [{ kind: 'data', type: 3, session, service: 1, offset: 0, data: text('ab'), checkpoint: { serial: 9, report: 0 } }, '03 05822c 00 01 00 02 09 00 6162'],
    [{ kind: 'data', type: 7, session, service: 1, offset: 4, data: text('z') }, '07 05822c 00 01 04 01 7a'],
    // The example of section 3.2.2: 1000 to 6000, with 1000-2999 and 4000-4499 received.
    [{ kind: 'report', session, serial: 1, checkpoint: 9, upper: 6000, lower: 1000, claims: [{ offset: 0, length: 2000 }, { offset: 3000, length: 500 }] }, '08 05822c 00 01 09 ae70 8768 02 00 8f50 9738 8374'],
    [{ kind: 'report-ack', session, serial: 1 }, '09 05822c 00 01'],
    [{ kind: 'cancel', session, by: 'sender', reason: 4 }, '0c 05822c 00 04'],
    [{ kind: 'cancel-ack', session, by: 'sender' }, '0d 05822c 00'],
    [{ kind: 'cancel', session, by: 'receiver', reason: 3 }, '0e 05822c 00 03'],
    [{ kind: 'cancel-ack', session, by: 'receiver', headerExtensions: [{ tag: 0xc0, value: unhex('0102') }], trailerExtensions: [{ tag: 1, value: unhex('') }] }, '0f 05822c 11 c0020102 0100'],
  ];
  it.each(cases)('%j', (s, h) => {
    expect(hex(encodeLtp(s))).toBe(h.replaceAll(' ', ''));
    expect(decodeLtp(unhex(h))).toEqual(s);
    const bytes = unhex(h);
    for (let n = 0; n < bytes.length; n++) expect(() => decodeLtp(bytes.subarray(0, n))).toThrow(WireError);
    expect(() => decodeLtp(Uint8Array.of(...bytes, 0))).toThrow(WireError);
    for (let i = 0; i < bytes.length; i++) for (let v = 0; v < 256; v++) {
      const bad = bytes.slice(); bad[i] = v;
      try { decodeLtp(bad); } catch (e) { if (!(e instanceof WireError)) throw e; }
    }
  });

  it.each([
    ['another version', '10 05822c 00 01 00 01 61'], ['an undefined type', '05 05822c 00 01 00 01 61'], ['a checkpoint with serial zero', '03 05822c 00 01 00 01 00 00 61'],
    ['a report without claims', '08 05822c 00 01 09 0a 00 00'], ['claims out of order', '08 05822c 00 01 09 0a 00 02 05 01 00 01'], ['a claim past the upper bound', '08 05822c 00 01 09 0a 00 01 05 06'],
    ['a report with equal bounds', '08 05822c 00 01 09 0a 0a 01 00 01'], ['an empty claim', '08 05822c 00 01 09 0a 00 01 00 00'], ['a huge claim count', '08 05822c 00 01 09 0a 00 ffffff7f 00 01'],
  ])('refuses %s', (_, h) => { expect(() => decodeLtp(unhex(h))).toThrow(WireError); });

  it('refuses to encode a checkpoint that does not fit its type', () => {
    const s: DataSegment = { kind: 'data', type: 0, session, service: 1, offset: 0, data: text('a') };
    expect(() => encodeLtp({ ...s, checkpoint: { serial: 1, report: 0 } })).toThrow(RangeError);
    expect(() => encodeLtp({ ...s, type: 1 })).toThrow(RangeError);
  });
});

describe('splitting a block', () => {
  it('marks the ends of the red part and of the block', () => {
    expect(split().map((s) => s.type)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 3]);
    expect(split({ redLength: 250 }).map((s) => [s.type, s.offset, s.data.length])).toEqual([[0, 0, 100], [0, 100, 100], [2, 200, 50], [4, 250, 100], [4, 350, 100], [4, 450, 100], [4, 550, 100], [4, 650, 100], [4, 750, 100], [4, 850, 100], [7, 950, 50]]);
    expect(split({ redLength: 0 }).at(-1)?.type).toBe(7);
    expect(split().filter((s) => s.checkpoint)).toHaveLength(1);
    expect(() => split({ redLength: 1001 })).toThrow(RangeError);
    expect(() => split({ maxData: 0 })).toThrow(RangeError);
    expect(() => splitBlock(new Uint8Array(0), { session, maxData: 1, firstCheckpoint: 1 })).toThrow(RangeError);
  });

  it('finds what a report says is missing', () => {
    const r: ReportSegment = { kind: 'report', session, serial: 1, checkpoint: 9, upper: 6000, lower: 1000, claims: [{ offset: 0, length: 2000 }, { offset: 3000, length: 500 }] };
    expect(missingRanges(r)).toEqual([{ offset: 3000, length: 1000 }, { offset: 4500, length: 1500 }]);
  });
});

describe('joining a block', () => {
  const wire = (s: LtpSegment) => decodeLtp(encodeLtp(s));

  it('in order, reversed, and with repeats', () => {
    for (const order of [split(), split().reverse(), split().flatMap((s) => [s, s])]) {
      const rx = new BlockReceiver(session, 70);
      order.forEach((s) => rx.add(wire(s)));
      expect(rx.block()).toEqual(block);
    }
    const rx = new BlockReceiver(session, 70); rx.add(split()[0]);
    expect(rx.add(split()[0])).toEqual({ status: 'duplicate' });
  });

  it('repairs lost segments with reports', () => {
    const rx = new BlockReceiver(session, 70); const tx = split();
    const lost = [0, 3, 4];
    let reply = tx.filter((_, i) => !lost.includes(i)).map((s) => rx.add(wire(s))).at(-1)?.reply as ReportSegment;
    expect(reply).toEqual({ kind: 'report', session, serial: 70, checkpoint: 50, lower: 0, upper: 1000, claims: [{ offset: 100, length: 200 }, { offset: 500, length: 500 }] });
    expect(rx.block()).toBeUndefined();
    // The checkpoint again gives the same report again.
    expect(rx.add(tx.at(-1)!)).toEqual({ status: 'duplicate', reply });
    expect(acknowledgeReport(reply)).toEqual({ kind: 'report-ack', session, serial: 70 });

    const again = resendMissing(block, reply, { session, maxData: 100, checkpoint: 51 });
    expect(again.map((s) => [s.type, s.offset, s.checkpoint])).toEqual([[0, 0, undefined], [0, 300, undefined], [1, 400, { serial: 51, report: 70 }]]);
    // One of them is lost too.
    reply = [again[0], again[2]].map((s) => rx.add(wire(s))).at(-1)?.reply as ReportSegment;
    expect(reply).toMatchObject({ serial: 71, checkpoint: 51, lower: 0, upper: 500, claims: [{ offset: 0, length: 300 }, { offset: 400, length: 100 }] });
    const [last] = resendMissing(block, reply, { session, maxData: 100, checkpoint: 52 });
    reply = rx.add(wire(last)).reply as ReportSegment;
    expect(missingRanges(reply)).toEqual([]);
    expect(resendMissing(block, reply, { session, maxData: 100, checkpoint: 53 })).toEqual([]);
    expect(rx.block()).toEqual(block);
  });

  it('delivers the red part when green data is lost', () => {
    const rx = new BlockReceiver(session, 70);
    split({ redLength: 250 }).filter((s) => s.offset !== 450).forEach((s) => rx.add(s));
    expect([rx.redComplete, rx.complete, rx.block()]).toEqual([true, false, undefined]);
    expect(rx.redPart()).toEqual(block.slice(0, 250));
  });

  it('cancels a session with mixed colors', () => {
    const rx = new BlockReceiver(session, 70);
    rx.add({ kind: 'data', type: 4, session, service: 1, offset: 100, data: text('a') });
    expect(rx.add({ kind: 'data', type: 0, session, service: 1, offset: 200, data: text('a') })).toEqual({ status: 'miscolored', reply: { kind: 'cancel', session, by: 'receiver', reason: 3 } });
    expect(rx.add(split()[0]).status).toBe('ignored');
  });

  it('ignores other sessions and data that does not fit', () => {
    const rx = new BlockReceiver(session, 70); const end = split().at(-1)!;
    expect(rx.add({ ...end, session: { engine: 5, number: 301 } }).status).toBe('ignored');
    expect(rx.add({ ...end, session: { engine: 5n, number: 300n } }).status).toBe('added');
    expect(rx.add({ ...end, type: 0, checkpoint: undefined, offset: 1000 }).status).toBe('ignored');
    expect(rx.add({ ...end, offset: 500 }).status).toBe('ignored');
    expect(rx.add({ ...end, service: 2 }).status).toBe('ignored');
    expect(rx.add({ kind: 'cancel', session, by: 'sender', reason: 0 })).toEqual({ status: 'canceled', reply: { kind: 'cancel-ack', session, by: 'sender' } });
  });
});
