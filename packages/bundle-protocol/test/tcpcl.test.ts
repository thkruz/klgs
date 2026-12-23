import { describe, expect, it } from 'vitest';
import { TRANSFER_LENGTH_EXTENSION, TcpclDecoder, encodeTcpcl } from '../src';
import type { TcpclMessage } from '../src';
import { hex, text, unhex } from './hex';

// Bytes written out by hand from the figures of RFC 9174 sections 4.2 to 6.1.
const cases: [TcpclMessage, string][] = [
  [{ kind: 'contact', canTls: false }, '64746e21 04 00'],
  [{ kind: 'sess-init', keepaliveS: 30, segmentMru: 65536, transferMru: 2n ** 64n - 1n, nodeId: 'ipn:10.0', extensions: [] }, '07 001e 0000000000010000 ffffffffffffffff 0008 69706e3a31302e30 00000000'],
  [{ kind: 'sess-init', keepaliveS: 0, segmentMru: 1, transferMru: 2, nodeId: '', extensions: [{ critical: true, type: 0x8001, value: unhex('aabb') }] }, '07 0000 0000000000000001 0000000000000002 0000 00000007 01 8001 0002 aabb'],
  [{ kind: 'segment', flags: 2, transferId: 5, extensions: [{ critical: false, type: TRANSFER_LENGTH_EXTENSION, value: unhex('0000000000000005') }], data: text('abc') }, '01 02 0000000000000005 0000000d 00 0001 0008 0000000000000005 0000000000000003 616263'],
  [{ kind: 'segment', flags: 1, transferId: 5, extensions: [], data: text('de') }, '01 01 0000000000000005 0000000000000002 6465'],
  [{ kind: 'segment', flags: 3, transferId: 6, extensions: [], data: text('f') }, '01 03 0000000000000006 00000000 0000000000000001 66'],
  [{ kind: 'ack', flags: 1, transferId: 5, length: 5 }, '02 01 0000000000000005 0000000000000005'],
  [{ kind: 'refuse', reason: 2, transferId: 7 }, '03 02 0000000000000007'],
  [{ kind: 'keepalive' }, '04'],
  [{ kind: 'reject', reason: 1, rejectedType: 0x7f }, '06 01 7f'],
  [{ kind: 'sess-term', reply: true, reason: 1 }, '05 01 01'],
];
const messages = cases.map(([m]) => m);
const stream = unhex(cases.map(([, h]) => h).join(''));
const after = (h: string, o = {}) => { const d = new TcpclDecoder(o); const got = d.push(unhex(`64746e210400${h}`)); return { d, got: got.slice(1) }; };

describe('TCPCL messages', () => {
  it.each(cases.map(([m, bytes]) => ({ kind: m.kind, m, bytes })))('encodes $kind: $bytes', ({ m, bytes }) => { expect(hex(encodeTcpcl(m))).toBe(bytes.replaceAll(' ', '')); });

  it('refuses values that do not fit', () => {
    expect(() => encodeTcpcl({ kind: 'segment', flags: 1, transferId: 1, extensions: [{ critical: false, type: 1, value: text('') }], data: text('') })).toThrow(/first segment/);
    expect(() => encodeTcpcl({ kind: 'segment', flags: 4, transferId: 1, extensions: [], data: text('') })).toThrow(RangeError);
    expect(() => encodeTcpcl({ kind: 'reject', reason: 256, rejectedType: 0 })).toThrow(RangeError);
  });
});

describe('TCPCL decoder', () => {
  it('gives the same messages for pieces of any size', () => {
    for (let size = 1; size <= stream.length; size++) {
      const d = new TcpclDecoder(); const got: TcpclMessage[] = [];
      for (let i = 0; i < stream.length; i += size) got.push(...d.push(stream.subarray(i, i + size)));
      expect(got).toEqual(messages);
      expect([d.problem, d.pending]).toEqual([undefined, 0]);
    }
  });

  it('gives a message with its last byte and not before', () => {
    const d = new TcpclDecoder(); d.push(stream.subarray(0, 6));
    const m = encodeTcpcl(messages[3]);
    expect(d.push(m.subarray(0, -1))).toEqual([]);
    expect(d.pending).toBe(m.length - 1);
    expect(d.push(m.subarray(-1))).toEqual([messages[3]]);
  });

  it('does not keep a view of the caller\'s bytes', () => {
    const d = new TcpclDecoder(); const buf = Buffer.from(stream.subarray(0, 40));
    d.push(buf); buf.fill(0xee);
    expect(d.push(stream.subarray(40))).toEqual(messages.slice(2));
  });

  it('keeps the good messages before a problem and then stays stopped', () => {
    const { d, got } = after('04 04 09 04');
    expect(got).toEqual([{ kind: 'keepalive' }, { kind: 'keepalive' }]);
    expect(d.problem).toEqual({ reason: 'unknown-type', type: 9 });
    expect(d.push(unhex('04'))).toEqual([]);
  });

  it('refuses another protocol at once, and another version', () => {
    const d = new TcpclDecoder(); d.push(text('G'));
    expect(d.problem).toEqual({ reason: 'bad-magic' });
    const v = new TcpclDecoder(); v.push(unhex('64746e2103'));
    expect(v.problem).toEqual({ reason: 'version', version: 3 });
  });

  it('refuses a length above the limit before the data comes', () => {
    expect(after('01 01 0000000000000001 0000000000000065', { maxFieldBytes: 100 }).d.problem).toEqual({ reason: 'too-large', size: 101 });
    expect(after('01 01 0000000000000001 0000000000000064', { maxFieldBytes: 100 }).d.problem).toBeUndefined();
  });

  it.each([['items longer than their list', '0000 00000006 00 0001 0002 aa'], ['a cut item header', '0000 00000002 00 00'], ['a node id that is not UTF-8', '0001 ff 00000000']])('refuses %s', (_, tail) => {
    expect(after(`07 0000 0000000000000001 0000000000000001 ${tail}`).d.problem?.reason).toBe('malformed');
  });

  it('ignores reserved flags', () => {
    expect(after('02 f1 0000000000000001 0000000000000002 05 fe 00').got).toEqual([{ kind: 'ack', flags: 0xf1, transferId: 1, length: 2 }, { kind: 'sess-term', reply: false, reason: 0 }]);
  });
});
