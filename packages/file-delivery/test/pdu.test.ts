import { describe, expect, it } from 'vitest';
import { CfdpError, MAX_SEGMENT_REQUESTS, MAX_TLVS, decodePdu, encodePdu, messagesToUser } from '../src';
import type { Pdu } from '../src';
import { bytes, hex, random } from './util';
import { handPdus, vectors } from './vectors';

const base = { crc: false, largeFile: false, segmentationControl: false, direction: 'toReceiver' as const, mode: 'acknowledged' as const, sourceId: 1n, sequenceNumber: 2n, destinationId: 3n };
const code = (f: () => unknown) => { try { f(); } catch (e) { return e instanceof CfdpError ? e.code : String(e); } return 'no error'; };

describe('pdu', () => {
  it('uses the smallest ID lengths that fit, up to 8 octets', () => {
    const b = encodePdu({ ...base, sourceId: 300n, type: 'prompt', response: 'nak' });
    expect(decodePdu(b)).toMatchObject({ entityIdLength: 2, sequenceLength: 1, sourceId: 300n });
    expect(code(() => encodePdu({ ...base, sourceId: 1n << 64n, type: 'prompt', response: 'nak' }))).toBe('field');
    expect(code(() => encodePdu({ ...base, sourceId: 300n, entityIdLength: 1, type: 'prompt', response: 'nak' }))).toBe('field');
  });

  it('keeps messages to user and other options in Metadata', () => {
    const p = decodePdu(bytes(handPdus[0]!.bytes));
    expect(p.type === 'metadata' && messagesToUser(p.options).map(hex)).toEqual(['4b4c']);
  });

  it('refuses a damaged CRC', () => {
    const b = encodePdu({ ...base, crc: true, type: 'eof', condition: 0, checksum: 5, fileSize: 9 });
    expect(decodePdu(b)).toMatchObject({ crc: true, fileSize: 9 });
    b[b.length - 3]! ^= 1;
    expect(code(() => decodePdu(b))).toBe('crc');
  });

  it('refuses wrong versions, lengths and codes', () => {
    const eof = bytes(handPdus[2]!.bytes);
    expect(code(() => decodePdu(Uint8Array.of(0x40, ...eof.subarray(1))))).toBe('version');
    expect(code(() => decodePdu(eof.subarray(0, -1)))).toBe('length');
    expect(code(() => decodePdu(Uint8Array.of(...eof, 0)))).toBe('length');
    expect(code(() => decodePdu(new Uint8Array(0)))).toBe('truncated');
    expect(code(() => decodePdu(bytes('200001 00 010203 0a')))).toBe('field');
    expect(code(() => decodePdu(bytes('200002 00 010203 0480')))).toBe('truncated');
  });

  it('bounds segment requests and TLVs', () => {
    const nak: Pdu = { ...base, type: 'nak', scope: { start: 0, end: 1 }, requests: Array.from({ length: MAX_SEGMENT_REQUESTS + 1 }, () => ({ start: 0, end: 1 })) };
    expect(code(() => encodePdu(nak))).toBe('limit');
    const field = 9 + 8 * (MAX_SEGMENT_REQUESTS + 1);
    const long = Uint8Array.of(0x28, field >> 8, field & 0xff, 0, 1, 2, 3, 8, ...new Uint8Array(field - 1));
    expect(code(() => decodePdu(long))).toBe('limit');
    const tlvs = Array.from({ length: MAX_TLVS + 1 }, () => [5, 0]).flat();
    expect(code(() => decodePdu(Uint8Array.of(0x20, 0, 8 + tlvs.length, 0, 1, 2, 3, 7, 0, 0, 0, 0, 0, 0, 0, ...tlvs)))).toBe('limit');
  });

  it('gives a PDU or a CfdpError for any damaged or random input', () => {
    const r = random(1);
    const good = vectors().pdus.map((c) => bytes(c.bytes));
    let failures = 0;
    for (let i = 0; i < 20_000; i++) {
      let b: Uint8Array = good[i % good.length]!.slice();
      if (i % 4 === 0) b = Uint8Array.from({ length: Math.floor(r() * 60) }, () => r() * 256);
      else {
        for (let k = 0; k < 3; k++) b[Math.floor(r() * b.length)] = r() * 256;
        if (i % 4 === 1) b = b.subarray(0, Math.floor(r() * b.length));
        if (i % 4 === 2 && b.length >= 3) { b[1] = (b.length - 4 - 8) >> 8; b[2] = b.length - 4 - 8; }
      }
      const c = code(() => decodePdu(b));
      if (c !== 'no error') failures++;
      expect(['no error', 'truncated', 'length', 'version', 'field', 'crc', 'limit']).toContain(c);
    }
    expect(failures).toBeGreaterThan(1000);
  });
});
