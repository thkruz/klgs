import { describe, expect, it } from 'vitest';
import * as node from '@klgs/host/crypto';
import * as page from '@klgs/host/crypto.browser';

const bytes = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 73 + seed * 151 + (i >> 3)) & 0xff);
const key = bytes(32, 7), iv = bytes(12, 9);
const both = [['Node', node], ['page', page]] as const;
const hex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16));

describe('Node and the page give the same bytes', () => {
  it('compares two different versions', () => { expect(node.sha256Hex).not.toBe(page.sha256Hex); });

  it('sha256Hex, also of parts, text and nothing', () => {
    for (const parts of [[], [''], ['abc'], ['label\0', bytes(100)], [bytes(0), bytes(64), 'é€😀'], [bytes(100_000)]]) expect(page.sha256Hex(...parts)).toBe(node.sha256Hex(...parts));
    for (const [, c] of both) expect(c.sha256Hex('a', 'bc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('aesEcb and aesCbc of whole blocks', () => {
    for (const n of [0, 16, 32, 160, 4096]) {
      expect(page.aesEcb(key, bytes(n))).toEqual(node.aesEcb(key, bytes(n)));
      expect(page.aesCbc(key, bytes(n))).toEqual(node.aesCbc(key, bytes(n)));
    }
    // FIPS 197, appendix C.3.
    const k = Uint8Array.from({ length: 32 }, (_, i) => i);
    for (const [, c] of both) expect(c.aesEcb(k, hex('00112233445566778899aabbccddeeff'))).toEqual(hex('8ea2b7ca516745bfeafc49904b496089'));
  });

  it('both refuse part of a block and a key of another length', () => {
    for (const [, c] of both) {
      for (const f of [c.aesEcb, c.aesCbc]) { expect(() => f(key, bytes(15))).toThrow(); expect(() => f(bytes(16), bytes(16))).toThrow(); expect(() => f(bytes(24), bytes(16))).toThrow(); }
      expect(() => c.gcmEncrypt(bytes(16), iv, bytes(4), bytes(0))).toThrow();
      expect(() => c.gcmDecrypt(bytes(16), iv, bytes(20), bytes(0))).toThrow();
    }
  });

  it('gcmEncrypt, and each opens what the other sealed', () => {
    for (const n of [0, 1, 15, 16, 17, 1000]) for (const a of [0, 1, 16, 33]) {
      const sealed = node.gcmEncrypt(key, iv, bytes(n), bytes(a, 3));
      expect(page.gcmEncrypt(key, iv, bytes(n), bytes(a, 3))).toEqual(sealed);
      for (const [, c] of both) expect(c.gcmDecrypt(key, iv, sealed, bytes(a, 3))).toEqual(bytes(n));
    }
  });

  it('gcmDecrypt refuses the same input: tag, text, header, IV, key or length changed', () => {
    const aad = bytes(9, 3), sealed = node.gcmEncrypt(key, iv, bytes(20), aad);
    const flip = (b: Uint8Array, at: number, bit = 0) => { const c = b.slice(); c[at] ^= 1 << bit; return c; };
    for (const [, c] of both) {
      for (let at = 0; at < sealed.length; at++) for (let bit = 0; bit < 8; bit++) expect(c.gcmDecrypt(key, iv, flip(sealed, at, bit), aad)).toBeNull();
      for (let n = 0; n < sealed.length; n++) expect(c.gcmDecrypt(key, iv, sealed.subarray(0, n), aad)).toBeNull();
      expect(c.gcmDecrypt(key, iv, sealed, flip(aad, 0))).toBeNull();
      expect(c.gcmDecrypt(key, iv, sealed, bytes(0))).toBeNull();
      expect(c.gcmDecrypt(key, flip(iv, 0), sealed, aad)).toBeNull();
      expect(c.gcmDecrypt(flip(key, 0), iv, sealed, aad)).toBeNull();
    }
  });

  it.each(both)('%s: does not change its input', (_, c) => {
    const text = bytes(32), aad = bytes(5), sealed = c.gcmEncrypt(key, iv, text, aad), copy = sealed.slice();
    c.aesEcb(key, text); c.aesCbc(key, text); c.gcmDecrypt(key, iv, sealed, aad);
    expect([text, aad, sealed, key, iv]).toEqual([bytes(32), bytes(5), copy, bytes(32, 7), bytes(12, 9)]);
  });
});

describe.each(both)('%s', (_, c) => {
  it('equalBytes', () => {
    expect(c.equalBytes(bytes(16), bytes(16))).toBe(true);
    for (let i = 0; i < 16; i++) { const other = bytes(16); other[i] ^= 1; expect(c.equalBytes(bytes(16), other)).toBe(false); }
    expect(() => c.equalBytes(bytes(16), bytes(15))).toThrow();
  });

  it('randomBytes: the size asked for, also above 65,536, and another draw each time', () => {
    for (const n of [0, 1, 32, 65_536, 200_000]) expect(c.randomBytes(n)).toHaveLength(n);
    expect(c.randomBytes(200_000).subarray(-32).some((b) => b !== 0)).toBe(true);
    expect(c.randomBytes(32)).not.toEqual(c.randomBytes(32));
    expect(c.randomBytes(8).constructor).toBe(Uint8Array);
  });

  it('randomInt: whole numbers below the limit, all of them', () => {
    const seen = new Set(Array.from({ length: 500 }, () => c.randomInt(5)));
    expect([...seen].sort()).toEqual([0, 1, 2, 3, 4]);
    expect(c.randomInt(1)).toBe(0);
    for (const bad of [0, -1, 1.5]) expect(() => c.randomInt(bad)).toThrow();
  });
});
