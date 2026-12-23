// Bundles must not get lost in silence, and one machine must not fill a node or remove what it stores.
import { decodeLtp, encodeBundle, encodeLtp, encodeTcpcl, payloadBlock, SegmentFlag, splitBlock, toDtnTime } from '@klgs/bundle-protocol';
import type { Bundle, DataSegment, LtpSegment } from '@klgs/bundle-protocol';
import { describe, expect, it } from 'vitest';
import { bundleNode } from '../src/index';
import type { NodeState } from '../src/state';
import { bytes, chain, START } from './chain';

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
type Chain = ReturnType<typeof chain>;
type Id = 'ops' | 'station' | 'uplink';
const state = (c: Chain, id: Id): NodeState => c.host(id).state as unknown as NodeState;
const plain = (o: { sequence?: number; destination?: string; size?: number; lifetime?: number; fragment?: { offset: number; totalLength: number } } = {}): Uint8Array => {
  const b: Bundle = {
    primary: {
      flags: o.fragment ? 1 : 4, crcType: 1, source: 'ipn:10.1', destination: o.destination ?? 'ipn:30.1', reportTo: 'ipn:10.0',
      created: { time: toDtnTime(START), sequence: o.sequence ?? 1 }, lifetime: o.lifetime ?? 3_600_000, ...(o.fragment && { fragment: o.fragment }),
    },
    blocks: [payloadBlock(bytes(o.size ?? 5), { crcType: 1 })],
  };
  return encodeBundle(b);
};
const ltp = (c: Chain, to: Id, s: LtpSegment): void => c.host('outsider').sendTo(to, 1113, encodeLtp(s), 1113);
const inject = (c: Chain, to: Id, bundle: Uint8Array, number: number): void => {
  for (const s of splitBlock(bundle, { session: { engine: 66, number }, maxData: 1400, firstCheckpoint: 1 })) ltp(c, to, s);
};
const wait = (c: Chain, ms = 1000): void => c.to(c.net.nowMs - START + ms);

describe('no bundle is lost in silence', () => {
  it('delivers each bundle once, with loss and power cuts at every node', () => {
    for (let seed = 1; seed <= 60; seed++) {
      const c = chain({ loss: 0.15, seed });
      let x = seed;
      const pick = (n: number): number => { x = (x * 48_271) % 2_147_483_647; return x % n; };
      c.plan([0, 4_000_000]);
      for (let i = 0; i < 6; i++) c.command(bytes(9000, i));
      for (let i = 0; i < 25; i++) {
        wait(c, 1 + pick(2500));
        const id = (['ops', 'station', 'uplink'] as const)[pick(3)];
        c.net.setPower(id, false); wait(c, 1 + pick(400)); c.net.setPower(id, true);
      }
      wait(c, 1_500_000);
      expect(c.got.map((g) => g.payload).sort(), `seed ${seed}`).toEqual([0, 1, 2, 3, 4, 5].map((i) => hex(bytes(9000, i))).sort());
      expect(state(c, 'uplink').ltpReceive).toEqual({});
    }
  });

  it.each([0, 20_000, 130_000])('refuses an LTP timeout of %i ms', (ltpTimeoutMs) => {
    expect(() => bundleNode({ node: 1, ltpTimeoutMs })).toThrow('ltpTimeoutMs');
  });

  it('drops fragments, and still takes the whole bundle', () => {
    const c = chain({ uplink: { check: 'off' } });
    inject(c, 'uplink', plain({ fragment: { offset: 0, totalLength: 10 } }), 1); inject(c, 'uplink', plain({ fragment: { offset: 5, totalLength: 10 } }), 2);
    wait(c); inject(c, 'uplink', plain({ size: 10 }), 3); wait(c);
    expect(c.actions('uplink')).toEqual(['dropped: fragment', 'dropped: fragment', 'received', 'delivered']);
  });

  it('drops a bundle that is too large to send on, and goes on with the next one', () => {
    const c = chain({ station: { check: 'off' } });
    const room = 1024 * 1024 - (plain({ size: 1_000_000 }).length - 1_000_000);
    c.plan([0, 4_000_000]);
    inject(c, 'station', plain({ size: room }), 1); wait(c); c.command(bytes(5)); wait(c, 5000);
    expect(c.actions('station').slice(0, 2)).toEqual(['received', 'dropped: too large to send on']);
    expect(c.got.map((g) => g.payload)).toEqual([hex(bytes(5))]);
  });
});

describe('another machine', () => {
  it('cannot finish or cancel a transfer to the neighbor', () => {
    const c = chain();
    c.net.setPower('uplink', false); c.plan([0, 4_000_000]); c.command(bytes(3000)); wait(c, 500);
    const data = c.frames.filter((f) => f.site === 'station').flatMap((f): DataSegment[] => {
      if (f.data[23] !== 17) return [];
      const s = decodeLtp(f.data.slice(42));
      return s.kind === 'data' ? [s] : [];
    });
    const { session } = data[0], upper = Math.max(...data.map((s) => s.offset + s.data.length));
    ltp(c, 'station', { kind: 'report', session, serial: 5, checkpoint: 0, lower: 0, upper, claims: [{ offset: 0, length: upper }] });
    ltp(c, 'station', { kind: 'cancel', session, by: 'receiver', reason: 0 });
    wait(c);
    expect([c.actions('station'), c.nodes.station.stored(c.host('station'))]).toEqual([['received'], 1]);
    c.net.setPower('uplink', true); wait(c, 60_000);
    expect(c.got).toHaveLength(1);
  });

  it('cannot fill a node with LTP sessions, checkpoints or finished blocks', () => {
    const c = chain({ uplink: { check: 'off' } }), bundle = plain({ size: 3000 }), [first] = splitBlock(bundle, { session: { engine: 66, number: 1 }, maxData: 1400, firstCheckpoint: 1 });
    for (let i = 1; i <= 2000; i++) ltp(c, 'uplink', { ...first, type: 1, checkpoint: { serial: i, report: 99_999 } });
    wait(c);
    expect(Object.values(state(c, 'uplink').ltpReceive).every((r) => r.segments.length <= 51)).toBe(true);
    for (let number = 2; number <= 3000; number++) ltp(c, 'uplink', { ...first, session: { engine: 66, number } });
    wait(c);
    expect(Object.keys(state(c, 'uplink').ltpReceive).length).toBeLessThanOrEqual(32);
    // Another address still gets through.
    c.plan([0, 4_000_000]); c.command(bytes(5)); wait(c, 5000);
    expect(c.got).toHaveLength(1);
    wait(c, 130_000);
    for (let n = 0; n < 500; n++) inject(c, 'uplink', plain({ sequence: 100 + n }), 5000 + n);
    wait(c);
    expect(c.got).toHaveLength(501);
    expect(Object.keys(state(c, 'uplink').ltpReceive)).toHaveLength(200);
  });

  it('cannot open more than 16 TCPCL sessions, or fill one with empty segments', () => {
    const c = chain(), h = c.host('outsider');
    const connections = Array.from({ length: 200 }, () => h.connect('uplink', 4556));
    wait(c);
    expect(Object.keys(state(c, 'uplink').tcpcl)).toHaveLength(16);
    const say = (m: Parameters<typeof encodeTcpcl>[0]): void => h.write(connections[0], encodeTcpcl(m));
    say({ kind: 'contact', canTls: false });
    say({ kind: 'sess-init', keepaliveS: 0, segmentMru: 1000, transferMru: 1000, nodeId: 'ipn:66.0', extensions: [] });
    for (let i = 0; i < 1000; i++) say({ kind: 'segment', flags: i ? 0 : SegmentFlag.start, transferId: 0, extensions: [], data: new Uint8Array(0) });
    wait(c);
    expect(Object.values(state(c, 'uplink').tcpcl).map((s) => s.receiving?.parts.length)).toContain(0);
  });

  it('cannot fill the store, and a bundle that was not kept can come again', () => {
    const c = chain({ station: { check: 'off', storeBytes: 1000 } }), size = plain().length;
    for (let i = 1; i <= 100; i++) inject(c, 'station', plain({ sequence: i, lifetime: 60_000 }), i);
    wait(c);
    expect(c.nodes.station.stored(c.host('station'))).toBe(Math.floor(1000 / size));
    expect(c.actions('station').at(-1)).toBe('dropped: storage full');
    expect(Object.keys(state(c, 'station').seen)).toHaveLength(Math.floor(1000 / size));
    inject(c, 'station', plain({ sequence: 500, destination: `dtn://${'x'.repeat(5000)}/` }), 500); wait(c);
    expect(c.actions('station').at(-1)).toBe('dropped: endpoint id too long');
  });
});
