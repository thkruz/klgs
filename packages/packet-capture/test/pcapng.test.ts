import { describe, expect, it } from 'vitest';
import { readPcapng, writePcapng } from '../src/index';
import type { ByteOrder, CaptureSection } from '../src/index';

const hex = (s: string) => new Uint8Array(Buffer.from(s.replace(/\s+/g, ''), 'hex'));
const time = 1_750_000_000_123_456_789n;
const sample = (byteOrder: ByteOrder): CaptureSection => ({
  byteOrder,
  comments: ['first note', 'second note, with an accent: é'],
  hardware: 'bench', os: 'none', application: 'example',
  interfaces: [
    { name: 'eth0', description: 'link A', comments: ['on the interface'] },
    { name: 'eth1', resolution: 'us', snapLength: 65535 },
  ],
  names: [{ ip: '192.0.2.10', names: ['a.example', 'alias.example'] }, { ip: '198.51.100.7', names: ['b.example'] }],
  tlsKeyLog: 'CLIENT_RANDOM 00 01\n',
  packets: [
    { timeNs: time, data: Uint8Array.of(1, 2, 3, 4, 5), comments: ['one', 'two'] },
    { timeNs: time, data: Uint8Array.of(6, 7, 8, 9), interfaceId: 1, originalLength: 100 },
    { timeNs: time + 1n, data: new Uint8Array(0) },
  ],
});

describe('pcapng', () => {
  it('recovers a single name byte from a capture missing its terminating zero', () => {
    // A five-byte IPv4 record followed by three padding bytes and the end record.
    const file = hex(`
      0a0d0d0a 0000001c 1a2b3c4d 0001 0000 ffffffffffffffff 0000001c
      00000004 0000001c 0001 0005 c0000201 61000000 0000 0000 0000001c`);
    expect(readPcapng(file)[0]!.names).toEqual([{ ip: '192.0.2.1', names: ['a'] }]);
  });

  it.each(['little', 'big'] as const)('writes and reads back in %s-endian order', (order) => {
    const [s, ...rest] = readPcapng(writePcapng(sample(order)));
    expect(rest).toEqual([]);
    const want = sample(order);
    expect(s).toMatchObject({
      byteOrder: order, comments: want.comments, hardware: 'bench', os: 'none', application: 'example',
      names: want.names, tlsKeyLog: want.tlsKeyLog, otherComments: [], skippedBlocks: [],
    });
    expect(s.interfaces.map((i) => [i.name, i.description, i.comments, i.linkType, i.snapLength, i.timeResolution])).toEqual([
      ['eth0', 'link A', ['on the interface'], 1, 0, 9], ['eth1', undefined, [], 1, 65535, 6],
    ]);
    expect(s.packets).toEqual([
      { timeNs: time, data: Uint8Array.of(1, 2, 3, 4, 5), interfaceId: 0, originalLength: 5, comments: ['one', 'two'] },
      { timeNs: 1_750_000_000_123_456_000n, data: Uint8Array.of(6, 7, 8, 9), interfaceId: 1, originalLength: 100, comments: [] },
      { timeNs: time + 1n, data: new Uint8Array(0), interfaceId: 0, originalLength: 0, comments: [] },
    ]);
  });

  it('writes the exact bytes of the draft layout', () => {
    const file = writePcapng({ byteOrder: 'big', packets: [{ timeNs: 0x1_0000_0002n, data: Uint8Array.of(0xaa), comments: ['hi'] }] });
    expect(Buffer.from(file).toString('hex')).toBe(Buffer.from(hex(`
      0a0d0d0a 0000001c 1a2b3c4d 0001 0000 ffffffffffffffff 0000001c
      00000001 00000020 0001 0000 00000000 0009 0001 09000000 0000 0000 00000020
      00000006 00000030 00000000 00000001 00000002 00000001 00000001 aa000000 0001 0002 68690000 0000 0000 00000030`)).toString('hex'));
  });

  // Hand-built bytes with the blocks and options an analyzer adds when it saves a commented file.
  it('reads a commented file with other blocks, options and sections', () => {
    const file = hex(`
      0a0d0d0a 00000028 1a2b3c4d 0001 0002 ffffffffffffffff 0001 0004 6e6f7465 0000 0000 00000028
      00000001 00000030 0001 0000 00040000
        0002 0004 65746830 000b 0004 00756470 000e 0008 0000000000000064 00000030
      00000bad 00000014 0001 0004 6e6f7065 00000014
      00000006 00000040 00000000 00000000 000f4241 00000002 00000002 bbcc0000
        0002 0004 00000001 0001 0005 6162 0063 64000000 0001 0001 78000000 00000040
      00000004 00000030 0002 0012 20010db8000000000000000000000001 6100 0000 0000 0000
        0001 0004 6e616d65 00000030
      00000005 00000020 00000000 00000000 00000001 0001 0004 73746174 00000020
      00000003 00000014 00000003 01020300 00000014
      0a0d0d0a 1c000000 4d3c2b1a 0100 0000 ffffffffffffffff 1c000000`);
    const [a, b] = readPcapng(file);
    expect(a.comments).toEqual(['note']);
    expect(a.interfaces[0]).toMatchObject({ name: 'eth0', timeResolution: 6, timeOffsetS: 100n, snapLength: 0x40000 });
    expect(a.packets).toEqual([
      { timeNs: 101_000_001_000n, data: Uint8Array.of(0xbb, 0xcc), interfaceId: 0, originalLength: 2, comments: ['ab', 'x'] },
      { timeNs: null, data: Uint8Array.of(1, 2, 3), interfaceId: 0, originalLength: 3, comments: [] },
    ]);
    expect(a.otherComments).toEqual([{ blockType: 4, comment: 'name' }, { blockType: 5, comment: 'stat' }]);
    expect(a.skippedBlocks).toEqual([0xbad]);
    expect(b).toMatchObject({ byteOrder: 'little', packets: [] });
  });

  it('reads power-of-two time resolution', () => {
    const file = hex(`
      0a0d0d0a 0000001c 1a2b3c4d 0001 0000 ffffffffffffffff 0000001c
      00000001 0000001c 0001 0000 00000000 0009 0001 8a000000 0000001c
      00000006 00000020 00000000 00000000 00000600 00000000 00000000 00000020`);
    expect(readPcapng(file)[0].packets[0].timeNs).toBe(1_500_000_000n);
  });

  it('rejects damaged files', () => {
    const file = writePcapng(sample('little'));
    expect(() => readPcapng(new Uint8Array(40))).toThrow('not a PCAPNG file');
    expect(() => readPcapng(file.subarray(0, file.length - 4))).toThrow('cut short');
    const bad = file.slice();
    bad[bad.length - 4] ^= 4;
    expect(() => readPcapng(bad)).toThrow('differ');
  });

  it('rejects input it cannot store', () => {
    const data = new Uint8Array(1);
    expect(() => writePcapng({ packets: [{ timeNs: -1n, data }] })).toThrow('does not fit');
    expect(() => writePcapng({ packets: [{ timeNs: 0n, data, interfaceId: 1 }] })).toThrow('interface 1');
    expect(() => writePcapng({ packets: [{ timeNs: 0n, data, comments: ['x'.repeat(65536)] }] })).toThrow('65535');
    expect(() => writePcapng({ packets: [], comments: ['a\0b'] })).toThrow('zero character');
  });
});
