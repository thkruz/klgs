import { describe, expect, it } from 'vitest';
import { arpReply, arpRequest, internetChecksum, ipv4Packet, macFromIp, tcpSegment, udpFrame, udpSegment } from '../src/index';
import { parseIp } from './frames';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const bytes = (s: string) => new Uint8Array(Buffer.from(s.replace(/\s/g, ''), 'hex'));
const a = { ip: '192.0.2.1', port: 1000 };
const b = { ip: '198.51.100.2', port: 2000 };

describe('checksums', () => {
  it('matches the example in RFC 1071 section 3', () => {
    expect(internetChecksum(bytes('0001 f203 f4f5 f6f7'))).toBe(0x220d); // The sum is ddf2, and the checksum is its complement.
  });
  it('pads an odd length with zero', () => {
    expect(internetChecksum(bytes('0001 f2'))).toBe(internetChecksum(bytes('0001 f200')));
  });
  it('fills in an IPv4 header worked by hand', () => {
    // 4500+0016+0007+4000+4011+c000+0201+c633+6402 = 2b164 -> b166, complement 4e99
    const p = ipv4Packet({ sourceIp: a.ip, destinationIp: b.ip, protocol: 17, id: 7, payload: bytes('4869') });
    expect(hex(p)).toBe('450000160007400040114e99c0000201c63364024869');
  });
  it('fills in a UDP checksum worked by hand', () => {
    // c000+0201+c633+6402+0011+000a + 03e8+07d0+000a+4869 = 2407c -> 407e, complement bf81
    expect(hex(udpSegment({ source: a, destination: b, payload: bytes('4869') }))).toBe('03e807d0000abf814869');
  });
  it('fills in a TCP checksum worked by hand', () => {
    // c000+0201+c633+6402+0006+0016 + 03e8+07d0+0001+0002+5018+1000+4869 = 2a08e -> a090, complement 5f6f
    const s = tcpSegment({ source: a, destination: b, seq: 1, ack: 2, flags: 0x18, window: 0x1000, payload: bytes('4869') });
    expect(hex(s)).toBe('03e807d00000000100000002501810005f6f00004869');
  });
  it('sends a UDP checksum of zero as ffff', () => {
    // 1f813 + 07eb = 1fffe -> ffff, and its complement is zero.
    const s = udpSegment({ source: a, destination: b, payload: bytes('07eb') });
    expect(hex(s.subarray(6, 8))).toBe('ffff');
  });
});

describe('frames', () => {
  it('derives locally administered unicast MAC addresses', () => {
    expect(macFromIp(a.ip)).toBe('02:00:c0:00:02:01');
  });
  it('builds an ARP exchange', () => {
    const ends = 'c0000201';
    expect(hex(arpRequest({ senderIp: a.ip, targetIp: '192.0.2.9' }))).toBe(`ffffffffffff0200${ends}08060001080006040001` + `0200${ends}${ends}000000000000c0000209`);
    expect(hex(arpReply({ senderIp: '192.0.2.9', targetIp: a.ip }))).toBe(`0200${ends}0200c000020908060001080006040002` + `0200c0000209c00002090200${ends}${ends}`);
  });
  it('builds a UDP frame with matching lengths', () => {
    const f = udpFrame({ source: a, destination: b, payload: Uint8Array.of(1, 2, 3) });
    expect(hex(f.subarray(0, 14))).toBe('0200c63364020200c00002010800');
    const ip = parseIp(f);
    expect([ip.from, ip.to, ip.protocol, ip.view.getUint16(4)]).toEqual([a.ip, b.ip, 17, 11]);
  });
  it('rejects bad addresses, ports and sizes', () => {
    expect(() => macFromIp('192.0.2.256')).toThrow('IPv4');
    expect(() => udpSegment({ source: { ip: a.ip, port: 70000 }, destination: b, payload: new Uint8Array(0) })).toThrow('port');
    expect(() => udpFrame({ source: a, destination: b, payload: new Uint8Array(65508) })).toThrow('length');
  });
});
