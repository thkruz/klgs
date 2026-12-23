import { createCipheriv } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { aesCmac, applySecurity, channelOf, processSecurity, splitProtected, SecurityMonitor, decodeFsr, encodeFsr, isFsr, type ProtectedFrame } from '../src';
import { hex, mission, seeded, single, tcHeader, tmHeader, unhex } from './helpers';

const KEY = seeded(4)(32);
const up = { link: 'tc', primaryHeader: tcHeader(0), segmentHeader: 0xc0 } as const;
const down = { link: 'tm', primaryHeader: tmHeader(0) } as const;

describe('octets on the link', () => {
  it('TC: MAC over the masked header, segment header, security header and data', () => {
    const p = applySecurity(single('ground', 'tc', KEY, { counter: 0x01020303n }), { link: 'tc', primaryHeader: unhex('20a1003007'), segmentHeader: 0xc5 & 0xc0, data: unhex('aabb') });
    expect(hex(p.securityHeader)).toBe('0009' + '01020304');
    expect(hex(p.data)).toBe('aabb');
    expect(p.securityTrailer).toEqual(aesCmac(KEY, unhex('0000000000' + 'c0' + '0009' + '01020304' + 'aabb')));
  });
  it('TM: 20 octets of additional data, with zeros in place of the IV', () => {
    const data = seeded(2)(50);
    const p = applySecurity(single('craft', 'tm', KEY), { ...down, data });
    const iv = unhex('000000000000000000000001');
    const cipher = createCipheriv('aes-256-gcm', KEY, iv);
    cipher.setAAD(unhex('000000000000' + '0009' + '00'.repeat(12)));
    const text = Buffer.concat([cipher.update(data), cipher.final()]);
    expect(hex(p.securityHeader)).toBe(`0009${hex(iv)}`);
    expect(hex(p.data)).toBe(hex(text));
    expect(hex(p.securityTrailer)).toBe(hex(cipher.getAuthTag()));
  });
  it('reads the channel from the header', () => {
    expect(channelOf({ link: 'tc', primaryHeader: unhex('03fffc0000'), segmentHeader: 0xff })).toEqual({ link: 'tc', scid: 1023, vcid: 63, mapId: 63 });
    expect(channelOf({ link: 'tm', primaryHeader: tmHeader(5) })).toEqual({ link: 'tm', scid: 0xa1, vcid: 5 });
    expect(() => channelOf({ link: 'tc', primaryHeader: unhex('00') })).toThrow(/header length/);
    expect(() => channelOf({ ...down, segmentHeader: 1 })).toThrow(/segment header/);
  });
});

describe('ProcessSecurity', () => {
  it('gives the data back for many sizes on both links', () => {
    const [ground, craft, random] = [mission('ground'), mission('craft'), seeded(9)];
    for (const n of [0, 1, 2, 15, 16, 17, 100, 255, 990, 1079]) {
      const data = random(n);
      const tc = processSecurity(craft, { ...up, ...applySecurity(ground, { ...up, data }) });
      const tm = processSecurity(ground, { ...down, ...applySecurity(craft, { ...down, data }) });
      expect(tc).toMatchObject({ status: 'ok', spi: 1, data });
      expect(tm).toMatchObject({ status: 'ok', spi: 17, data });
    }
  });
  it('refuses every single changed bit under the mask, and moves nothing', () => {
    for (const [frame, sender, receiver] of [[up, single('ground', 'tc', KEY), single('craft', 'tc', KEY)], [down, single('craft', 'tm', KEY), single('ground', 'tm', KEY)]] as const) {
      const good: ProtectedFrame = { ...frame, ...applySecurity(sender, { ...frame, data: Uint8Array.of(5, 6) }) };
      for (const part of ['securityHeader', 'data', 'securityTrailer'] as const) {
        for (let bit = 0; bit < good[part].length * 8; bit++) {
          const changed = good[part].slice();
          changed[bit >> 3] ^= 0x80 >> (bit & 7);
          const r = processSecurity(receiver, { ...good, [part]: changed });
          expect(r.status).toBe(part === 'securityHeader' && bit < 16 ? 'bad-spi' : 'bad-mac');
          expect('data' in r).toBe(false);
        }
      }
      expect(receiver.counter(9)).toBe(0n);
      expect(processSecurity(receiver, good).status).toBe('ok');
      expect(processSecurity(receiver, good).status).toBe('bad-sequence');
    }
  });
  it('covers the segment header, and not the masked header bits', () => {
    const receiver = single('craft', 'tc', KEY);
    const good = { ...up, ...applySecurity(single('ground', 'tc', KEY), { ...up, data: Uint8Array.of(1) }) };
    expect(processSecurity(receiver, { ...good, segmentHeader: 0x40 }).status).toBe('bad-mac');
    expect(processSecurity(receiver, { ...good, segmentHeader: undefined }).status).toBe('bad-mac');
    expect(processSecurity(receiver, { ...good, primaryHeader: unhex('20a1000099') }).status).toBe('ok');
  });
  it('refuses cut frames of every length', () => {
    const receiver = single('craft', 'tc', KEY);
    const p = applySecurity(single('ground', 'tc', KEY), { ...up, data: Uint8Array.of(1, 2, 3) });
    const field = unhex(hex(p.securityHeader) + hex(p.data) + hex(p.securityTrailer));
    for (let n = 0; n < field.length; n++) expect(processSecurity(receiver, { ...up, ...splitProtected('tc', field.subarray(0, n)) }).status).toBe(n < 2 ? 'bad-spi' : 'bad-mac');
    expect(processSecurity(receiver, { ...up, ...splitProtected('tc', field) }).status).toBe('ok');
  });
  it('calls the SA bad when it is not operational, has no active key, or belongs to another channel or link', () => {
    const [ground, craft] = [mission('ground'), mission('craft')];
    const frame = () => ({ ...up, ...applySecurity(ground, { ...up, data: Uint8Array.of(1) }) });
    expect(processSecurity(craft, { ...frame(), segmentHeader: 0xc1 }).status).toBe('bad-spi');
    expect(processSecurity(craft, { ...frame(), primaryHeader: unhex('00a2000000') }).status).toBe('bad-spi');
    craft.keys.deactivate(128);
    expect(processSecurity(craft, frame()).status).toBe('bad-spi');
    craft.stop(2);
    expect(processSecurity(craft, { ...frame(), ...applySecurity(ground, { ...up, segmentHeader: 0xc1, data: Uint8Array.of(1) }), segmentHeader: 0xc1 }).status).toBe('bad-spi');
    expect(() => processSecurity(ground, frame())).toThrow(/does not receive/);
  });
  it('sends nothing without a working SA', () => {
    const ground = mission('ground');
    expect(() => applySecurity(ground, { ...up, primaryHeader: tcHeader(5), data: KEY })).toThrow(/no SA/);
    expect(() => applySecurity(ground, { ...up, data: KEY }, 2)).toThrow(/not operational/);
    ground.keys.deactivate(128);
    expect(() => applySecurity(ground, { ...up, data: KEY })).toThrow(/not operational/);
  });
});

describe('frame security report', () => {
  it('goes through all flags and values and back', () => {
    for (let i = 0; i < 16; i++) {
      const r = { alarm: !!(i & 8), badSequence: !!(i & 4), badMac: !!(i & 2), badSa: !!(i & 1), lastSpi: i * 4369, lastSequence: i * 17 };
      const ocf = encodeFsr(r);
      expect(ocf[0]).toBe(0xc0 | i);
      expect(decodeFsr(ocf)).toEqual(r);
      expect(isFsr(ocf)).toBe(true);
    }
    expect(isFsr(unhex('01000000'))).toBe(false);
    for (const bad of ['', 'c00000', 'c000000000', '01000000', 'd0000000', '80000000']) expect(() => decodeFsr(unhex(bad))).toThrow();
  });
  it('has flags of the last frame only, and an alarm that stays until the reset', () => {
    const m = new SecurityMonitor();
    const note = (status: 'ok' | 'bad-spi' | 'bad-mac' | 'bad-sequence', counter: bigint) => { m.note({ status, spi: 1, counter }); return hex(encodeFsr(m.report)); };
    expect(note('ok', 0x105n)).toBe('c0000105');
    expect(note('bad-mac', 6n)).toBe('ca000106');
    expect(note('bad-sequence', 7n)).toBe('cc000107');
    expect(note('bad-spi', 8n)).toBe('c9000108');
    expect(note('ok', 9n)).toBe('c8000109');
    m.resetAlarm();
    expect(hex(encodeFsr(m.report))).toBe('c0000109');
  });
});
