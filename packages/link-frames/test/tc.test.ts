import { describe, expect, it } from 'vitest';
import { LinkFrameError, TcReassembler, TcSegmenter, decodeClcw, decodeControlCommand, decodeTcFrame, encodeClcw, encodeControlFrame, encodeSpacePacket, encodeTcFrame } from '../src';
import type { Clcw, TcFrameFields, TcManaged } from '../src';
import { concat } from '../src/bytes';
import { count, hex, random, unhex } from './util';

const packet = (n: number) => encodeSpacePacket({ type: 1, secondaryHeader: false, apid: 9, sequenceFlags: 3, sequenceCount: 1, data: count(n - 6) });

describe('TC transfer frame', () => {
  const fields: TcFrameFields = { bypass: false, controlCommand: false, scid: 0x2a5, vcid: 9, sequenceNumber: 0x7e, segmentHeader: { sequenceFlags: 3, mapId: 5 }, data: unhex('a1a2') };
  const managed: TcManaged = { fecf: false, segmentHeader: true };
  it('lays out the primary and segment headers', () => {
    // 00 0 0 00 1010100101 | 001001 0000000111 | 7e | 11 000101
    expect(hex(encodeTcFrame(fields, { fecf: false }))).toBe('02a524077ec5a1a2');
    const got = decodeTcFrame(unhex('02a524077ec5a1a2'), managed);
    expect(got).toEqual({ ...fields, securityHeader: new Uint8Array(0), securityTrailer: new Uint8Array(0), length: 8 });
  });
  it('drops fill after the frame and handles security lengths', () => {
    const full = { ...fields, securityHeader: count(6), securityTrailer: count(16) };
    const bytes = encodeTcFrame(full, { fecf: true });
    const m: TcManaged = { fecf: true, segmentHeader: () => true, scid: 0x2a5, security: (vc, map) => (vc === 9 && map === 5 ? { headerLength: 6, trailerLength: 16 } : undefined) };
    for (let fill = 0; fill <= 8; fill++) {
      expect(decodeTcFrame(concat([bytes, new Uint8Array(fill).fill(0x55)]), m)).toEqual({ ...full, length: bytes.length });
    }
    for (let n = 0; n < bytes.length; n++) expect(() => decodeTcFrame(bytes.subarray(0, n), m)).toThrow(LinkFrameError);
  });
  it('round trips every data size', () => {
    const r = random(6);
    for (let n = 1; n <= 1016; n += n < 20 ? 1 : 83) {
      const f = { ...fields, vcid: r.int(0, 63), sequenceNumber: r.int(0, 255), bypass: !r.int(0, 1), data: r.bytes(n) };
      expect(decodeTcFrame(encodeTcFrame(f, { fecf: true }), { fecf: true, segmentHeader: true }).data).toEqual(f.data);
    }
    expect(encodeTcFrame({ ...fields, data: count(1016) }, { fecf: true }).length).toBe(1024);
    expect(() => encodeTcFrame({ ...fields, data: count(1017) }, { fecf: true })).toThrow(/1024/);
  });
  it('validates in order', () => {
    const good = encodeTcFrame(fields, { fecf: true });
    const change = (at: number, value: number, m: TcManaged = { fecf: true, segmentHeader: true }) => {
      const b = new Uint8Array(good);
      b[at] = value;
      return () => decodeTcFrame(b, m);
    };
    expect(change(0, 0x42)).toThrow(/version/);
    expect(change(0, 0x02, { fecf: true, segmentHeader: true, scid: 1 })).toThrow(/spacecraft/);
    expect(change(0, 0x0e)).toThrow(/spare/);
    expect(change(0, 0x12)).toThrow(/flag/);
    expect(change(3, 4)).toThrow(/no data/);
    expect(change(6, 0)).toThrow(/error control/);
  });
  it('makes Type-BC frames', () => {
    const unlock = encodeControlFrame({ type: 'unlock' }, { scid: 0xa1, vcid: 0 }, { fecf: false });
    expect(hex(unlock)).toBe('30a100050000');
    const vr = encodeControlFrame({ type: 'setVr', vr: 0x42 }, { scid: 0xa1, vcid: 0 }, { fecf: false });
    expect(hex(vr)).toBe('30a1000700820042');
    const f = decodeTcFrame(vr, { fecf: false, segmentHeader: true, security: () => ({ headerLength: 6, trailerLength: 16 }) });
    expect([f.segmentHeader, f.securityHeader.length, decodeControlCommand(f.data)]).toEqual([undefined, 0, { type: 'setVr', vr: 0x42 }]);
    expect(decodeControlCommand(f.data.subarray(0, 2))).toBeNull();
    expect(decodeControlCommand(unhex('01'))).toBeNull();
    expect(() => encodeTcFrame({ ...fields, controlCommand: true }, { fecf: true })).toThrow(LinkFrameError);
    expect(() => encodeTcFrame({ ...fields, controlCommand: true, bypass: true }, { fecf: true })).toThrow(/segment/);
  });
});

describe('segments over MAPs', () => {
  const feed = (r: TcReassembler, segments: ReturnType<TcSegmenter['segment']>, vc = 0) => segments.flatMap((s) => r.push(vc, s.segmentHeader, s.data));
  it('cuts and joins packets of many sizes, on interleaved MAPs', () => {
    const cut = new TcSegmenter({ maxData: 50 });
    const join = new TcReassembler({ maxLength: 4096 });
    for (const n of [7, 49, 50, 51, 100, 101, 1500]) {
      const p = packet(n);
      const a = cut.segment(p, 0);
      expect(a.map((s) => s.segmentHeader.sequenceFlags)).toEqual(a.length === 1 ? [3] : [1, ...Array<number>(a.length - 2).fill(0), 2]);
      const b = cut.segment(packet(n + 1), 1);
      const out: Uint8Array[] = [];
      for (let i = 0; i < b.length; i++) {
        if (a[i]) out.push(...join.push(0, a[i]!.segmentHeader, a[i]!.data));
        out.push(...join.push(0, b[i]!.segmentHeader, b[i]!.data));
      }
      expect(out).toEqual([p, packet(n + 1)]);
    }
    expect(join.dropped).toBe(0);
  });
  it('accepts blocked packets and passes MAP_SDUs through', () => {
    const join = new TcReassembler({ maxLength: 4096, content: (_, map) => (map === 1 ? 'sdu' : 'packets') });
    const two = concat([packet(8), packet(9)]);
    expect(join.push(0, { sequenceFlags: 3, mapId: 0 }, two)).toEqual([packet(8), packet(9)]);
    const sdu = count(90);
    expect(feed(join, new TcSegmenter({ maxData: 40 }).segment(sdu, 1))).toEqual([sdu]);
  });
  it('drops units with missing, extra or oversized portions', () => {
    const cut = new TcSegmenter({ maxData: 20 });
    const join = new TcReassembler({ maxLength: 100 });
    const s = cut.segment(packet(60), 0);
    expect(feed(join, [s[1]!, s[2]!])).toEqual([]);
    expect(feed(join, [s[0]!, s[2]!])).toEqual([]);
    expect(feed(join, [s[0]!, ...s])).toEqual([packet(60)]);
    expect(feed(join, cut.segment(packet(150), 0))).toEqual([]);
    expect(join.push(0, { sequenceFlags: 3, mapId: 0 }, packet(20).subarray(0, 19))).toEqual([]);
    expect(join.dropped).toBeGreaterThanOrEqual(5);
    feed(join, [s[0]!]);
    join.reset(0);
    expect(feed(join, [s[1]!, s[2]!])).toEqual([]);
  });
  it('restores a partial unit from a snapshot', () => {
    const s = new TcSegmenter({ maxData: 20 }).segment(packet(30), 2);
    const a = new TcReassembler({ maxLength: 100 });
    a.push(1, s[0]!.segmentHeader, s[0]!.data);
    const b = new TcReassembler({ maxLength: 100 }, JSON.parse(JSON.stringify(a.snapshot())));
    expect(b.push(1, s[1]!.segmentHeader, s[1]!.data)).toEqual([packet(30)]);
  });
});

describe('CLCW', () => {
  const clcw: Clcw = { statusField: 5, copInEffect: 1, vcid: 33, noRf: true, noBitLock: false, lockout: true, wait: false, retransmit: true, farmB: 2, reportValue: 0x9c };
  it('lays out all fields', () => {
    // 0 00 101 01 | 100001 00 | 1 0 1 0 1 10 0 | 9c
    expect(hex(encodeClcw(clcw))).toBe('1584ac9c');
    expect(decodeClcw(unhex('1584ac9c'))).toEqual(clcw);
    const r = random(7);
    for (let i = 0; i < 100; i++) {
      const c = { statusField: r.int(0, 7), copInEffect: 1, vcid: r.int(0, 63), noRf: !r.int(0, 1), noBitLock: !r.int(0, 1), lockout: !r.int(0, 1), wait: !r.int(0, 1), retransmit: !r.int(0, 1), farmB: r.int(0, 3), reportValue: r.int(0, 255) };
      expect(decodeClcw(encodeClcw(c))).toEqual(c);
    }
  });
  it('refuses other reports and reserved bits', () => {
    for (const bad of ['81000000', '21000000', '00000000', '01010000', '01000100', '010000', '0100000000']) expect(() => decodeClcw(unhex(bad))).toThrow(LinkFrameError);
    expect(() => encodeClcw({ ...clcw, reportValue: 256 })).toThrow(LinkFrameError);
  });
});
