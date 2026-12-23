import { expect } from 'vitest';
import { internetChecksum, transportChecksum } from '../src/index';

export interface Tcp { from: string; to: string; seq: number; ack: number; flags: number; mss?: number; payload: Uint8Array }

/** Takes an Ethernet frame with IPv4 apart and checks every length and checksum on the way. */
export function parseIp(frame: Uint8Array) {
  const v = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  expect(v.getUint16(12)).toBe(0x0800);
  expect(frame[14]).toBe(0x45);
  expect(v.getUint16(16)).toBe(frame.length - 14);
  expect(internetChecksum(frame.subarray(14, 34))).toBe(0);
  const from = frame.subarray(26, 30).join('.');
  const to = frame.subarray(30, 34).join('.');
  const segment = frame.subarray(34);
  expect(transportChecksum(from, to, frame[23], segment)).toBe(0);
  return { from, to, protocol: frame[23], segment, view: new DataView(segment.buffer, segment.byteOffset, segment.byteLength) };
}

export function parseTcp(frame: Uint8Array): Tcp {
  const { from, to, protocol, segment, view: v } = parseIp(frame);
  expect(protocol).toBe(6);
  const header = (segment[12] >> 4) * 4;
  return {
    from: `${from}:${v.getUint16(0)}`, to: `${to}:${v.getUint16(2)}`, seq: v.getUint32(4), ack: v.getUint32(8), flags: segment[13],
    mss: header > 20 ? v.getUint16(22) : undefined, payload: segment.subarray(header),
  };
}

/** Rebuilds the byte stream one address sent, using only the sequence numbers. */
export function reassemble(segments: Tcp[], from: string): Uint8Array {
  const mine = segments.filter((s) => s.from === from);
  const isn = mine.find((s) => s.flags & 2)!.seq;
  const placed = mine.filter((s) => s.payload.length).map((s) => ({ at: (s.seq - isn - 1 + 2 ** 32) % 2 ** 32, data: s.payload }));
  const out = new Uint8Array(Math.max(0, ...placed.map((p) => p.at + p.data.length)));
  const filled = new Uint8Array(out.length);
  for (const p of placed) { out.set(p.data, p.at); filled.fill(1, p.at, p.at + p.data.length); }
  expect(filled.every((f) => f === 1)).toBe(true);
  return out;
}
