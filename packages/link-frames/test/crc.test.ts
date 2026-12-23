import { describe, expect, it } from 'vitest';
import { appendCrc16, checkCrc16, crc16 } from '../src';
import { random } from './util';

// Long division as 132.0-B-3 4.1.6.2.2 writes it: (X^16 M(X) + X^(n-16) L(X)) mod G(X).
function polynomial(data: Uint8Array): number {
  const bits = Array.from(data).flatMap((b) => Array.from({ length: 8 }, (_, i) => (b >> (7 - i)) & 1));
  const m = bits.concat(Array<number>(16).fill(0));
  for (let i = 0; i < 16; i++) m[i]! ^= 1;
  const g = [1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (let i = 0; i < bits.length; i++) if (m[i]) for (let j = 0; j < g.length; j++) m[i + j]! ^= g[j]!;
  return parseInt(m.slice(-16).join(''), 2);
}

describe('frame error control', () => {
  it('matches the published check value of CRC-16/IBM-3740', () => {
    expect(crc16(new TextEncoder().encode('123456789'))).toBe(0x29b1);
  });
  it('matches polynomial division and gives a zero syndrome', () => {
    const r = random(1);
    for (let n = 2; n < 300; n += 7) {
      const data = r.bytes(n);
      expect(crc16(data)).toBe(polynomial(data));
      const frame = appendCrc16(data);
      expect(checkCrc16(frame)).toBe(true);
      const bit = r.int(0, frame.length * 8 - 1);
      frame[bit >> 3]! ^= 1 << (bit & 7);
      expect(checkCrc16(frame)).toBe(false);
    }
  });
});
