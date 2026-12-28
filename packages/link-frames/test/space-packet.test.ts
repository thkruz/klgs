import { describe, expect, it } from 'vitest';
import { LinkFrameError, PacketExtractor, PacketSequencer, decodeSpacePacket, encodeIdlePacket, encodeSpacePacket, isIdlePacket, spacePacketLength } from '../src';
import { concat } from '../src/bytes';
import { count, hex, random, unhex } from './util';

const packet = (n: number, apid = 5) => encodeSpacePacket({ type: 0, secondaryHeader: false, apid, sequenceFlags: 3, sequenceCount: 0, data: count(n - 6) });

describe('space packets', () => {
  it('knows the full length as soon as all six header bytes arrive', () => {
    const p = packet(37);
    expect(spacePacketLength(p.subarray(0, 5))).toBeUndefined();
    expect(spacePacketLength(p.subarray(0, 6))).toBe(37);
  });

  it('lays out the primary header', () => {
    // 000 1 1 01010101010 | 01 00000000000101 | length 3 - 1
    const p = { type: 1 as const, secondaryHeader: true, apid: 0x2aa, sequenceFlags: 1, sequenceCount: 5, data: unhex('010203') };
    expect(hex(encodeSpacePacket(p))).toBe('1aaa40050002010203');
    expect(decodeSpacePacket(unhex('1aaa40050002010203'))).toEqual(p);
  });
  it('round trips many sizes up to the maximum', () => {
    const r = random(2);
    for (const n of [1, 2, 7, 255, 256, 1109, 65535, 65536]) {
      const p = { type: r.int(0, 1) as 0 | 1, secondaryHeader: false, apid: r.int(0, 2046), sequenceFlags: r.int(0, 3), sequenceCount: r.int(0, 16383), data: r.bytes(n) };
      expect(decodeSpacePacket(encodeSpacePacket(p))).toEqual(p);
    }
  });
  it('refuses malformed input', () => {
    const good = packet(12);
    for (let n = 0; n < good.length; n++) expect(() => decodeSpacePacket(good.subarray(0, n))).toThrow(LinkFrameError);
    expect(() => decodeSpacePacket(concat([good, unhex('00')]))).toThrow(LinkFrameError);
    expect(() => decodeSpacePacket(unhex('2005c000000000'))).toThrow(/version/);
    expect(() => decodeSpacePacket(unhex('0fffc000000000'))).toThrow(/secondary/);
    const base = { type: 0 as const, secondaryHeader: false, apid: 1, sequenceFlags: 3, sequenceCount: 0, data: unhex('00') };
    for (const bad of [{ apid: 2048 }, { sequenceFlags: 4 }, { sequenceCount: 16384 }, { data: new Uint8Array(0) }, { data: new Uint8Array(65537) }, { apid: 0x7ff, secondaryHeader: true }]) {
      expect(() => encodeSpacePacket({ ...base, ...bad })).toThrow(LinkFrameError);
    }
  });
  it('makes idle packets of any size from 7 octets', () => {
    for (const n of [7, 8, 100, 65542]) {
      const p = encodeIdlePacket(n);
      expect(p.length).toBe(n);
      expect(isIdlePacket(p)).toBe(true);
      expect(decodeSpacePacket(p).apid).toBe(0x7ff);
    }
    expect(() => encodeIdlePacket(6)).toThrow(LinkFrameError);
    expect(() => encodeIdlePacket(65543)).toThrow(LinkFrameError);
  });
  it('counts per APID modulo 16384 and restores', () => {
    const s = new PacketSequencer({ '9': 16383 });
    expect([s.next(9), s.next(9), s.next(10)]).toEqual([16383, 0, 0]);
    expect(() => s.packet(10, new Uint8Array(0))).toThrow(LinkFrameError);
    const again = new PacketSequencer(s.snapshot());
    expect(decodeSpacePacket(again.packet(10, unhex('aa'))).sequenceCount).toBe(1);
  });
});

describe('packet extraction', () => {
  it('gives whole packets from any cut of a stream', () => {
    const r = random(3);
    const packets = Array.from({ length: 60 }, () => packet(r.int(7, 90), r.int(0, 2046)));
    const stream = concat(packets);
    for (let trial = 0; trial < 20; trial++) {
      const x = new PacketExtractor();
      const out: Uint8Array[] = [];
      for (let at = 0; at < stream.length; ) {
        const n = r.int(1, 120);
        out.push(...x.push(stream.subarray(at, at + n)));
        at += n;
      }
      expect(out).toEqual(packets);
    }
  });
  it('waits for a first header pointer after a gap', () => {
    const a = packet(20);
    const b = packet(10);
    const x = new PacketExtractor();
    expect(x.push(a.subarray(0, 8))).toEqual([]);
    x.gap();
    expect(x.dropped).toBe(1);
    expect(x.push(b)).toEqual([]);
    expect(x.push(a.subarray(8), 0x7ff)).toEqual([]);
    expect(x.push(concat([a.subarray(15), b]), 5)).toEqual([b]);
  });
  it('trusts the pointer over the lengths and keeps a partial over idle data', () => {
    const a = packet(20);
    const b = packet(10);
    const x = new PacketExtractor();
    x.push(a.subarray(0, 8), 0);
    expect(x.push(count(30), 0x7fe)).toEqual([]);
    expect(x.push(a.subarray(8), 0x7ff)).toEqual([a]);
    x.push(a.subarray(0, 8), 0);
    expect(x.push(concat([count(3), b]), 3)).toEqual([b]);
    x.push(a.subarray(0, 8), 0);
    expect(x.push(count(30), 0x7ff)).toEqual([]);
    expect(x.push(b, 0)).toEqual([b]);
    expect(x.dropped).toBe(2);
    expect(x.push(b, 500)).toEqual([]);
  });
  it('drops a run it cannot read and recovers at the next pointer', () => {
    const x = new PacketExtractor();
    expect(x.push(unhex('ffffffffffffffff'))).toEqual([]);
    expect(x.dropped).toBe(1);
    expect(x.push(packet(9), 0)).toEqual([packet(9)]);
  });
});
