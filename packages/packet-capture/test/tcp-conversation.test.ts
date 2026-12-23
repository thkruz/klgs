import { describe, expect, it } from 'vitest';
import { tcpConversation } from '../src/index';
import type { TcpConversationOptions } from '../src/index';
import { parseTcp, reassemble } from './frames';

const MS = 1_000_000n;
const t0 = 1_750_000_000_000_000_000n;
const client = { ip: '192.0.2.10', port: 49152 };
const server = { ip: '198.51.100.20', port: 8080 };
const pattern = (n: number, k: number) => Uint8Array.from({ length: n }, (_, i) => (i * k + (i >> 8)) & 0xff);
const names: [number, string][] = [[2, 'S'], [1, 'F'], [8, 'P'], [16, 'A']];
const flagText = (f: number) => names.filter(([bit]) => f & bit).map(([, n]) => n).join('');

function run(o: Partial<TcpConversationOptions>) {
  const packets = tcpConversation({ client, server, openNs: t0, writes: [], ...o });
  for (let i = 1; i < packets.length; i++) expect(packets[i].timeNs >= packets[i - 1].timeNs).toBe(true);
  const segments = packets.map((p) => parseTcp(p.data));
  const of = (side: { ip: string; port: number }) => reassemble(segments, `${side.ip}:${side.port}`);
  return { packets, segments, sent: { client: of(client), server: of(server) } };
}

describe('tcp conversation', () => {
  it('opens, carries data both ways and closes with the right numbers', () => {
    const { packets, segments } = run({
      client: { ...client, isn: 1000 }, server: { ...server, isn: 5000 },
      writes: [{ timeNs: t0 + 10n * MS, from: 'client', data: pattern(100, 3) }, { timeNs: t0 + 20n * MS, from: 'server', data: pattern(2000, 5) }],
      close: { timeNs: t0 + 30n * MS, from: 'client' },
    });
    expect(segments.map((s, i) => [packets[i].from[0], flagText(s.flags), s.seq, s.ack, s.payload.length])).toEqual([
      ['c', 'S', 1000, 0, 0], ['s', 'SA', 5000, 1001, 0], ['c', 'A', 1001, 5001, 0],
      ['c', 'PA', 1001, 5001, 100], ['s', 'A', 5001, 1101, 0],
      ['s', 'A', 5001, 1101, 1460], ['s', 'PA', 6461, 1101, 540], ['c', 'A', 1101, 7001, 0],
      ['c', 'FA', 1101, 7001, 0], ['s', 'FA', 7001, 1102, 0], ['c', 'A', 1102, 7002, 0],
    ]);
    expect(segments.map((s) => s.mss)).toEqual([1460, 1460, ...Array(9).fill(undefined)]);
    expect(packets[3].timeNs).toBe(t0 + 10n * MS);
  });

  it('reassembles crossing streams, past the window and past the end of the sequence numbers', () => {
    const up = pattern(200_000, 7);
    const down = pattern(150_000, 11);
    const { segments, sent } = run({
      client: { ...client, isn: 0xffffff00 }, mss: 1000, window: 8000,
      writes: [
        { timeNs: t0 + 5n * MS, from: 'client', data: up.subarray(0, 90_000) }, { timeNs: t0 + 5n * MS, from: 'server', data: down },
        { timeNs: t0 + 6n * MS, from: 'client', data: up.subarray(90_000) },
      ],
      close: { timeNs: t0 + 7n * MS, from: 'server' },
    });
    expect(sent.client).toEqual(up);
    expect(sent.server).toEqual(down);
    expect(Math.max(...segments.map((s) => s.payload.length))).toBe(1000);
    // No side ever has more than one window of unacknowledged data.
    const isn = 0xffffff00;
    let acked = 0;
    for (const s of segments.slice(3)) {
      const rel = (n: number) => (n - isn + 2 ** 32) % 2 ** 32;
      if (s.from.startsWith(server.ip)) acked = Math.max(acked, rel(s.ack));
      else expect(rel(s.seq) + s.payload.length - acked).toBeLessThanOrEqual(8000);
    }
  });

  it('retransmits a lost segment and acknowledges it only then', () => {
    const data = pattern(3500, 13);
    const { packets, segments, sent } = run({
      client: { ...client, isn: 0 }, mss: 1000,
      writes: [{ timeNs: t0 + 5n * MS, from: 'client', data, lostSegments: [1] }],
      close: { timeNs: t0 + 6n * MS, from: 'client' },
    });
    expect(sent.client).toEqual(data);
    const again = packets.findIndex((p) => p.retransmission);
    expect(segments[again]).toMatchObject({ seq: 1001, payload: data.subarray(1000, 2000) });
    expect(packets[again].timeNs - packets.find((_, i) => segments[i].seq === 1001 && segments[i].payload.length)!.timeNs).toBe(200n * MS);
    const acks = segments.map((s, i) => ({ i, s })).filter(({ s }) => s.from.startsWith(server.ip)).map(({ i, s }) => [i < again, s.ack]);
    expect(acks.filter(([before]) => before).map(([, n]) => n)).toEqual([1, 1001, 1001, 1001]);
    expect(acks.filter(([before]) => !before)[0][1]).toBe(3501);
    expect(flagText(segments[segments.length - 3].flags)).toBe('FA');
  });

  it('gives the same bytes for the same input', () => {
    expect(run({}).packets).toEqual(run({}).packets);
  });

  it('rejects impossible input', () => {
    const data = Uint8Array.of(1);
    expect(() => run({ writes: [{ timeNs: t0, from: 'client', data }] })).toThrow('before the connection opens');
    expect(() => run({ writes: [{ timeNs: t0 + 9n * MS, from: 'client', data }], close: { timeNs: t0 + 8n * MS, from: 'client' } })).toThrow('after the close');
    expect(() => run({ writes: [{ timeNs: t0 + 9n * MS, from: 'client', data, lostSegments: [1] }] })).toThrow('segment 1');
    expect(() => run({ mss: 0 })).toThrow('mss');
  });
});
