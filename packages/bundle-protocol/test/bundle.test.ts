import { describe, expect, it } from 'vitest';
import {
  BlockFlag, BundleFlag, DTN_EPOCH_MS, NULL_EID, WireError, bundleAgeBlock, checkBundle, crc16, decodeBundle, eidFromCbor, eidToCbor, encodeBundle, encodePrimary,
  expired, hopCountBlock, payloadBlock, payloadOf, previousNodeBlock, readBundleAge, readHopCount, readPreviousNode, toDtnTime,
} from '../src';
import type { Bundle, CrcType, Primary } from '../src';
import { hex, text, unhex } from './hex';

const NOW = Date.UTC(2030, 5, 1);
const primary = (o: Partial<Primary> = {}): Primary => ({
  flags: 0, crcType: 1, destination: 'ipn:20.7', source: 'ipn:10.1', reportTo: 'ipn:10.0', created: { time: toDtnTime(NOW), sequence: 3 }, lifetime: 60_000, ...o,
});
const sample = (o: Partial<Primary> = {}, crcType: CrcType = 1): Bundle => ({
  primary: primary({ crcType, ...o }),
  blocks: [previousNodeBlock(2, 'ipn:15.0', { crcType }), bundleAgeBlock(3, 250, { crcType }), hopCountBlock(4, { limit: 30, count: 2 }, { crcType }), payloadBlock(text('status report 1'), { crcType })],
});

describe('endpoint ids', () => {
  it.each([['dtn:none', [1, 0]], ['ipn:2.1', [2, [2, 1]]], ['dtn://alpha/mail', [1, '//alpha/mail']], ['ipn:18446744073709551615.0', [2, [18446744073709551615n, 0]]]])('%s', (eid, cbor) => {
    expect(eidToCbor(eid)).toEqual(cbor);
    expect(eidFromCbor(cbor)).toBe(eid);
  });
  it.each(['ipn:1', 'ipn:01.2', 'ipn:1.18446744073709551616', 'dtn:alpha', 'dtn://alpha', 'http://alpha/', ''])('refuses "%s"', (eid) => { expect(() => eidToCbor(eid)).toThrow(RangeError); });
  it.each([[[3, 1]], [[2, [1]]], [[2, 5]], [[1, 1]], [[1, 'none']], [[2, [1, -1]]], [7]])('refuses the CBOR form %j', (v) => { expect(() => eidFromCbor(v as never)).toThrow(WireError); });
});

describe('bundles', () => {
  it.each([0, 1, 2] as const)('go there and back with CRC type %i', (crcType) => {
    const b = sample({}, crcType);
    const bytes = encodeBundle(b);
    expect([bytes[0], bytes.at(-1)]).toEqual([0x9f, 0xff]);
    const back = decodeBundle(bytes);
    expect(back).toEqual(b);
    expect(hex(encodeBundle(back))).toBe(hex(bytes));
    expect(payloadOf(back)).toEqual(text('status report 1'));
    expect([readPreviousNode(back.blocks[0]), readBundleAge(back.blocks[1]), readHopCount(back.blocks[2])]).toEqual(['ipn:15.0', 250, { limit: 30, count: 2 }]);
  });

  it('writes the primary block of RFC 9173 Appendix A.1.1.1', () => {
    const p = primary({ crcType: 0, destination: 'ipn:1.2', source: 'ipn:2.1', reportTo: 'ipn:2.1', created: { time: 0, sequence: 40 }, lifetime: 1_000_000 });
    expect(hex(encodePrimary(p))).toBe('88070000820282010282028202018202820201820018281a000f4240');
  });

  it('computes the CRC with only the CRC value set to zero', () => {
    const raw = encodePrimary(primary());
    expect(raw[raw.length - 3]).toBe(0x42);
    const zeroed = raw.slice().fill(0, raw.length - 2);
    expect((raw.at(-2)! << 8) | raw.at(-1)!).toBe(crc16(zeroed));
  });

  it('carries fragments and values above 2^53', () => {
    const b: Bundle = { primary: primary({ flags: BundleFlag.fragment, fragment: { offset: 100, totalLength: 104 }, lifetime: 2n ** 60n, created: { time: 5, sequence: 2n ** 64n - 1n } }), blocks: [payloadBlock(text('abcd'))] };
    expect(decodeBundle(encodeBundle(b))).toEqual(b);
    expect(() => encodeBundle({ ...b, primary: { ...b.primary, fragment: { offset: 101, totalLength: 104 } } })).toThrow(/total length/);
    expect(() => encodeBundle({ ...b, primary: { ...b.primary, flags: 0 } })).toThrow(RangeError);
  });

  it('refuses every cut and every changed byte', () => {
    const bytes = encodeBundle(sample());
    for (let n = 0; n < bytes.length; n++) expect(() => decodeBundle(bytes.subarray(0, n)), `cut at ${n}`).toThrow(WireError);
    for (let i = 0; i < bytes.length; i++) {
      const bad = bytes.slice(); bad[i] ^= 0x01;
      expect(() => decodeBundle(bad), `byte ${i}`).toThrow(WireError);
    }
    expect(() => decodeBundle(Uint8Array.of(...bytes, 0))).toThrow(/extra bytes/);
  });

  it('never throws anything but a WireError on changed bytes without a CRC', () => {
    const bytes = encodeBundle(sample({}, 0));
    for (let i = 0; i < bytes.length; i++) for (let v = 0; v < 256; v++) {
      const bad = bytes.slice(); bad[i] = v;
      try { decodeBundle(bad); } catch (e) { if (!(e instanceof WireError)) throw e; }
    }
  });

  it('names the rules that a bundle breaks', () => {
    const [prev, age, hops, payload] = sample().blocks;
    const cases: [Bundle, RegExp][] = [
      [{ primary: primary(), blocks: [] }, /one payload block/],
      [{ primary: primary(), blocks: [payload, age] }, /must be last/],
      [{ primary: primary(), blocks: [age, { ...hops, number: 3 }, payload] }, /unique/],
      [{ primary: primary(), blocks: [{ ...age, number: 1 }, payload] }, /block number 1/],
      [{ primary: primary(), blocks: [prev, { ...prev, number: 9 }, payload] }, /only one previous node/],
      [{ primary: primary({ created: { time: 0, sequence: 1 } }), blocks: [payload] }, /bundle age/],
      [{ primary: primary({ source: NULL_EID }), blocks: [payload] }, /must-not-fragment/],
      [{ primary: primary({ flags: BundleFlag.adminRecord | BundleFlag.reportDelivery }), blocks: [payload] }, /status reports/],
      [{ primary: primary({ flags: BundleFlag.adminRecord }), blocks: [{ ...payload, flags: BlockFlag.reportIfUnprocessed }] }, /status report/],
      [{ primary: primary(), blocks: [{ ...age, data: text('a') }, payload] }, /block 3/],
    ];
    for (const [b, why] of cases) { expect(checkBundle(b).join('; ')).toMatch(why); expect(() => encodeBundle(b)).toThrow(why); }
    expect(checkBundle(sample())).toEqual([]);
  });

  it('expires when the age is above the lifetime', () => {
    const b = sample();
    expect(b.primary.created.time + DTN_EPOCH_MS).toBe(NOW);
    expect([expired(b, NOW), expired(b, NOW + 60_000), expired(b, NOW + 60_001)]).toEqual([false, false, true]);
    // Without a clock on one of the two sides, the bundle age block counts: 250 ms here.
    expect([expired(b, null, 59_750), expired(b, null, 59_751)]).toEqual([false, true]);
    const noClock = sample({ created: { time: 0, sequence: 1 } });
    expect([expired(noClock, NOW), expired(noClock, NOW, 60_000)]).toEqual([false, true]);
    expect(() => expired({ ...b, blocks: [payloadBlock(text('x'))] }, null)).toThrow(RangeError);
  });
});
