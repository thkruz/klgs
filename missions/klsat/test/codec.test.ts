import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { CodecError, crc32, decode, encode, fromHex, toHex, SequenceCounter, seqDelta } from '../src/codec';

const fixtures: { name: string; hex: string; decoded: any }[] = JSON.parse(
  readFileSync(new URL('../protocol/fixtures.json', import.meta.url), 'utf8'),
);

describe('codec vs fixtures', () => {
  it('has every packet kind and invalid cases', () => {
    const names = fixtures.map((f) => f.name);
    for (const n of ['cmd-ping', 'hk-live', 'hk-playback', 'att-physical', 'img-chunk-0', 'ver-completed-list-images', 'hk-seq-16383', 'hk-seq-0-after-wrap'])
      expect(names).toContain(n);
    expect(names.filter((n) => n.startsWith('invalid-')).length).toBeGreaterThanOrEqual(4);
  });
  it('has APID 2 sensors fixtures, with no-sample fields decoded as null and the playback flag', () => {
    const byName = (n: string) => fixtures.find((f) => f.name === n)!;
    for (const n of ['sens-physical', 'sens-simulated', 'sens-playback', 'sens-no-sample', 'sens-seq-16383', 'invalid-short-sensors']) expect(byName(n)).toBeDefined();
    const none: any = decode(fromHex(byName('sens-no-sample').hex));
    expect(none.kind).toBe('sensors');
    expect([none.lightLux, none.pressureHpa, none.proximityCm, ...none.accel, ...none.gyro, ...none.mag].every((v) => v === null)).toBe(true);
    expect((decode(fromHex(byName('sens-playback').hex)) as any).playback).toBe(true);
    expect(byName('sens-physical').hex.length / 2).toBe(6 + 9 + 53);
  });
  it('has protocol 2 housekeeping with the sun sensor as a 7th channel, and keeps decoding 6 channel (protocol 1) frames', () => {
    const byName = (n: string) => fixtures.find((f) => f.name === n)!;
    const sunlit: any = decode(fromHex(byName('hk-sun-sunlit').hex));
    const eclipse: any = decode(fromHex(byName('hk-sun-eclipse').hex));
    const override: any = decode(fromHex(byName('hk-sun-override').hex));
    const noLight: any = decode(fromHex(byName('hk-sun-no-phone-light').hex));
    expect(sunlit.channels).toHaveLength(7);
    expect(sunlit.channels[6]).toMatchObject({ physical: 3, simulated: 128000, effective: 128000, source: 2, policy: 1 });
    expect(eclipse.channels[6]).toMatchObject({ simulated: 0, effective: 0 }); expect(eclipse.channels[4].effective).toBe(0);
    expect(override.channels[6]).toMatchObject({ simulated: 128000, effective: 5000, policy: 3 });
    expect(noLight.channels[6].physical).toBeNull();
    const v1: any = decode(fromHex(byName('hk-live').hex));
    expect(v1.channels).toHaveLength(6);
    expect(byName('hk-sun-sunlit').hex.length / 2).toBe(byName('hk-live').hex.length / 2 + 19);
  });
  it('cmd-ping matches the PROTOCOL.md hex', () => {
    expect(fixtures.find((f) => f.name === 'cmd-ping')!.hex).toBe('1805c000000c000001a28b9928000000000101');
  });
  for (const f of fixtures) {
    if (f.name.startsWith('invalid-')) {
      it(`rejects ${f.name}`, () => {
        try { decode(fromHex(f.hex)); throw new Error('decoded'); } catch (e) {
          expect(e).toBeInstanceOf(CodecError);
          expect((e as CodecError).code).toBe(f.decoded.error);
        }
      });
    } else if (f.decoded.kind === 'linkSecurityReply') {
      it(`leaves ${f.name} to the space link`, () => { expect(() => decode(fromHex(f.hex))).toThrow(/apid 12/); });
    } else {
      it(`decodes and re-encodes ${f.name}`, () => {
        const p = decode(fromHex(f.hex));
        expect(JSON.parse(JSON.stringify(p))).toEqual(f.decoded);
        expect(toHex(encode(p))).toBe(f.hex);
      });
    }
  }
  it('APID 10 network block is optional: old 44 byte packets decode without it, new ones carry it and re-encode identically', () => {
    const byName = (n: string) => fixtures.find((f) => f.name === n)!;
    const old: any = decode(fromHex(byName('gps-real-sent').hex));
    expect(old.netState).toBeUndefined(); expect(byName('gps-real-sent').hex.length / 2).toBe(6 + 9 + 44);
    const net: any = decode(fromHex(byName('gps-net-position-real').hex));
    expect(net).toMatchObject({ netState: 2, netAccM: 25, netAgeS: 7, netLatDeg: 0.5, netLonDeg: 0.75, netAltM: 12, realLatDeg: 1.25 });
    expect(byName('gps-net-position-real').hex.length / 2).toBe(6 + 9 + 44 + 21);
    const hidden: any = decode(fromHex(byName('gps-net-position').hex));
    expect(hidden.netState).toBe(2); expect(hidden.netLatDeg).toBeNull(); expect(hidden.netLonDeg).toBeNull();
  });
  it('sequence counter wraps at 16383', () => {
    const c = new SequenceCounter();
    let last = 0;
    for (let i = 0; i < 16385; i++) last = c.next(1);
    expect(last).toBe(16384 & 0x3fff);
    expect(seqDelta(16383, 0)).toBe(1);
  });
  it('crc32 matches the IEEE check value', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });
});

describe('SET_MODE power save', () => {
  const base = { kind: 'command' as const, seq: 1, utcMs: 1000, commandId: 9, opcode: 2 };
  it('round-trips POWER_SAVE with and without the interval', () => {
    const a = decode(encode({ ...base, mode: 2 })) as any;
    expect(a.mode).toBe(2); expect(a.engineeringIntervalS).toBeUndefined();
    const b = decode(encode({ ...base, mode: 2, engineeringIntervalS: 600 })) as any;
    expect(b.mode).toBe(2); expect(b.engineeringIntervalS).toBe(600);
    expect(encode({ ...base, mode: 1 }).length).toBe(encode({ ...base, mode: 2 }).length);
  });
});


describe('the size of housekeeping without its channels', () => {
  it('is that of the dictionary layout', () => {
    const dict = JSON.parse(readFileSync(new URL('../protocol/dictionary.json', import.meta.url), 'utf8'));
    const items: { off?: number; t?: string; rel?: string; repeat?: string; base?: number; stride?: number }[] = dict.packetLayouts['1'].items;
    const width = (t: string) => Number(t.slice(1)) / 8;
    const channels = items.find((i) => i.repeat === 'channels')!;
    const rest = channels.base! + items.filter((i) => i.rel === 'end').reduce((sum, i) => sum + width(i.t!), 0);
    expect(rest).toBe(16);
    // A protocol 1 packet that is one byte short: the decoder names the size it needs for 6 channels.
    const full = fromHex(fixtures.find((f) => f.name === 'hk-live')!.hex);
    const size = 6 + 9 + rest + 6 * channels.stride!;
    const short = full.slice(0, size - 1);
    new DataView(short.buffer).setUint16(4, short.length - 7);
    expect(() => decode(short)).toThrow(`need ${rest + 6 * channels.stride!}, have ${rest + 6 * channels.stride! - 1}`);
  });
});
