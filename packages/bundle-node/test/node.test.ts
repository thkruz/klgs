import { addBib, encodeBundle, encodeLtp, payloadBlock, splitBlock, toDtnTime } from '@klgs/bundle-protocol';
import type { Bundle } from '@klgs/bundle-protocol';
import { describe, expect, it } from 'vitest';
import { bundleNode } from '../src/index';
import { bytes, chain, KEY, START } from './chain';

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

describe('planned uplink', () => {
  it('drops a bundle at the forwarding station when the first hop used its whole allowance', () => {
    const c = chain();
    c.plan([0, 10_000]);
    c.nodes.ops.send(c.host('ops'), { destination: 'ipn:30.1', payload: bytes(5), lifetimeMs: 60_000, hopLimit: 1 });
    c.to(5000);
    expect(c.nodes.station.log(c.host('station'))).toContainEqual(expect.objectContaining({ action: 'dropped', reason: 'too many hops' }));
    expect(c.got).toEqual([]);
  });

  it('holds commands at the station until the planned time, and keeps their order', () => {
    const c = chain();
    c.plan([60_000, 90_000]);
    for (let i = 0; i < 5; i++) c.command(bytes(20, i));
    c.to(59_999);
    expect([c.got.length, c.nodes.station.stored(c.host('station')), c.nodes.ops.stored(c.host('ops'))]).toEqual([0, 5, 0]);
    c.to(61_000);
    expect(c.got.map((x) => x.payload)).toEqual([0, 1, 2, 3, 4].map((i) => hex(bytes(20, i))));
    expect(c.got[0].atMs).toBeGreaterThan(START + 60_000);
    expect(c.nodes.station.stored(c.host('station'))).toBe(0);
  });

  it('starts nothing outside a contact, and goes on in the next one', () => {
    const c = chain();
    c.plan([1000, 2000], [50_000, 60_000]);
    c.to(3000); c.command(bytes(5)); c.to(49_999);
    expect(c.got).toEqual([]);
    c.to(51_000);
    expect(c.got).toHaveLength(1);
  });

  it('uses a plan that arrives after the command', () => {
    const c = chain();
    c.command(bytes(5)); c.to(10_000);
    c.plan([20_000, 30_000]); c.to(15_000);
    c.plan([16_000, 17_000]); c.to(16_500);
    expect(c.got).toHaveLength(1);
    c.to(100_000);
    expect(c.got).toHaveLength(1);
  });

  it('drops a command that expires before its contact', () => {
    const c = chain();
    c.plan([60_000, 90_000]); c.command(bytes(5), 30_000); c.to(100_000);
    expect(c.got).toEqual([]);
    expect(c.actions('station')).toEqual(['received', 'dropped: expired']);
  });
});

describe('records', () => {
  it('evicts the oldest entry without dropping notifications', () => {
    const actions: string[] = [];
    const c = chain({ station: { logLimit: 1, onRecord: (_host, entry) => { actions.push(entry.action); } } });
    c.plan([0, 1_000_000]); c.to(500); c.command(bytes(9)); c.to(5000);
    expect(actions).toEqual(['received', 'forwarded']);
    expect(c.actions('station')).toEqual(['forwarded']);
  });

  it('writes every field of a bundle at each node', () => {
    const c = chain();
    c.plan([0, 1_000_000]); c.to(500); c.command(bytes(9)); c.to(5000);
    expect([c.actions('ops'), c.actions('station'), c.actions('uplink')]).toEqual([['created', 'forwarded'], ['received', 'forwarded'], ['received', 'delivered']]);
    const bundle = { source: 'ipn:10.1', destination: 'ipn:30.1', createdMs: START + 500, sequence: '1', lifetimeMs: '3600000', integrity: 'valid' };
    expect(c.nodes.station.log(c.host('station'))).toMatchObject([{ over: 'tcpcl', peer: '192.0.2.10', bundle }, { over: 'ltp', peer: '203.0.113.30', bundle }]);
  });

  it('lets the sender set the creation time, sequence number, lifetime and service', () => {
    const c = chain();
    c.plan([0, 1_000_000]);
    c.nodes.ops.send(c.host('ops'), { destination: 'ipn:30.1', payload: bytes(3), lifetimeMs: 5000, createdMs: START - 1000, sequence: 77, service: 4 });
    c.command(bytes(3)); c.to(3000);
    expect(c.nodes.uplink.log(c.host('uplink')).filter((r) => r.action === 'delivered').map((r) => r.bundle)).toMatchObject([
      { source: 'ipn:10.4', createdMs: START - 1000, sequence: '77', lifetimeMs: '5000' }, { source: 'ipn:10.1', sequence: '78' },
    ]);
  });

  it.each([['ipn:99.1', 'no route'], ['dtn://somewhere/x', 'no route'], ['ipn:10.5', 'no such service']])('says why a bundle for %s goes nowhere', (destination, reason) => {
    const c = chain();
    c.nodes.ops.send(c.host('ops'), { destination, payload: bytes(1), lifetimeMs: 1000 });
    expect(c.actions('ops')).toEqual(['created', `dropped: ${reason}`]);
  });
});

describe('trouble on the way', () => {
  it.each([1, 2, 3])('delivers large bundles once, in order, over links that lose 10 percent (%i)', (n) => {
    const c = chain({ loss: 0.1 });
    c.plan([0, 4_000_000]);
    for (let i = 0; i < 6; i++) c.command(bytes(20_000 * n, i));
    c.to(3_000_000);
    expect(c.got.map((x) => x.payload)).toEqual([0, 1, 2, 3, 4, 5].map((i) => hex(bytes(20_000 * n, i))));
  });

  it('delivers once after a cut link and a power cut in the middle of a transfer', () => {
    const c = chain();
    c.plan([0, 4_000_000]);
    c.net.setLink('center', 'station', false);
    c.command(bytes(100_000)); c.to(100_000);
    expect(c.actions('ops')).toContain('retry: no answer');
    c.net.setLink('center', 'station', true);
    while (!c.actions('station').includes('received')) c.to(c.net.nowMs - START + 5);
    c.net.setPower('station', false); c.to(c.net.nowMs - START + 20_000); c.net.setPower('station', true);
    c.to(c.net.nowMs - START + 200_000);
    expect(c.got.map((x) => x.payload)).toEqual([hex(bytes(100_000))]);
    expect(c.nodes.ops.stored(c.host('ops'))).toBe(0);
  });

  it('delivers once from any save, with the same frames', () => {
    const run = (reload: boolean) => {
      const c = chain({ loss: 0.1 });
      c.plan([5000, 4_000_000]);
      for (let i = 0; i < 4; i++) c.command(bytes(9000, i));
      for (let t = 0; t <= 200_000; t += t < 20_000 ? 7 : 997) { c.to(t); if (reload) c.reload(); }
      c.to(200_000);
      return { got: c.got, frames: c.frames.map((f) => `${f.timeNs} ${hex(f.data)}`), saved: c.net.save() };
    };
    const whole = run(false), parts = run(true);
    expect(whole.got).toHaveLength(4);
    expect(parts.got).toEqual(whole.got);
    expect(parts.frames).toEqual(whole.frames);
    expect(parts.saved).toBe(whole.saved);
  });

  it('closes idle sessions and forgets finished ones', () => {
    const c = chain();
    c.plan([0, 4_000_000]); c.command(bytes(50)); c.to(400_000);
    for (const id of ['ops', 'station', 'uplink']) expect(c.host(id).state).toMatchObject({ tcpcl: {}, ltpSend: {}, ltpReceive: {}, active: {} });
  });
});

describe('integrity', () => {
  const forged = (o: { key?: Uint8Array; sequence?: number; lifetime?: number } = {}): Uint8Array => {
    const b: Bundle = {
      primary: { flags: 4, crcType: 1, source: 'ipn:10.1', destination: 'ipn:30.1', reportTo: 'ipn:10.0', created: { time: toDtnTime(START), sequence: o.sequence ?? 900 }, lifetime: o.lifetime ?? 3_600_000 },
      blocks: [payloadBlock(bytes(4), { crcType: 1 })],
    };
    return encodeBundle(o.key ? addBib(b, { targets: [0, 1], key: o.key, source: 'ipn:10.0' }) : b);
  };
  /** Sends bundle bytes from a machine that is not a node. */
  const inject = (c: ReturnType<typeof chain>, bundle: Uint8Array, number = 1): void => {
    for (const s of splitBlock(bundle, { session: { engine: 66, number }, maxData: 1400, firstCheckpoint: 1 })) c.host('outsider').sendTo('uplink', 1113, encodeLtp(s), 1113);
  };

  it('drops a bundle without a signature or with a wrong one', () => {
    const c = chain();
    inject(c, forged(), 1); inject(c, forged({ key: bytes(48, 9) }), 2); c.to(1000);
    expect(c.got).toEqual([]);
    expect(c.nodes.uplink.log(c.host('uplink'))).toMatchObject([
      { action: 'dropped', reason: 'integrity', peer: '203.0.113.66', bundle: { integrity: 'none' } }, { action: 'dropped', reason: 'integrity', bundle: { integrity: 'hmac-mismatch' } },
    ]);
  });

  it('delivers it when the check only records or is off, and says so', () => {
    const c = chain();
    c.nodes.uplink.setCheck(c.host('uplink'), 'record'); inject(c, forged({ sequence: 1 }), 1); c.to(1000);
    c.nodes.uplink.setCheck(c.host('uplink'), 'off'); inject(c, forged({ sequence: 2 }), 2); c.to(2000);
    expect(c.nodes.uplink.log(c.host('uplink')).filter((r) => r.action === 'delivered').map((r) => r.bundle?.integrity)).toEqual(['none', 'not checked']);
  });

  it('drops a copy of a good bundle, also after it expired', () => {
    const c = chain(), good = forged({ key: KEY, lifetime: 10_000 });
    inject(c, good, 1); c.to(1000); inject(c, good, 2); c.to(2000); c.to(20_000); inject(c, good, 3); c.to(21_000);
    expect(c.actions('uplink')).toEqual(['received', 'delivered', 'dropped: duplicate', 'dropped: expired']);
  });

  it('never saves a key', () => {
    const c = chain();
    c.command(bytes(5)); c.to(1000);
    expect(c.net.save()).not.toContain(Buffer.from(KEY).toString('base64'));
  });
});

describe('wrong input', () => {
  it('survives random bytes on both ports', () => {
    const c = chain(), h = c.host('outsider');
    for (let i = 0; i < 300; i++) {
      const junk = Uint8Array.from({ length: 1 + (i % 60) }, () => Math.floor(h.random() * 256));
      h.sendTo('uplink', 1113, junk, 1113);
      const connection = h.connect('uplink', 4556);
      h.write(connection, i % 2 ? junk : Uint8Array.from([0x64, 0x74, 0x6e, 0x21, 4, 0, ...junk]));
    }
    c.plan([0, 1_000_000]); c.command(bytes(5)); c.to(200_000);
    expect(c.got).toHaveLength(1);
    expect(c.host('uplink').state).toMatchObject({ tcpcl: {} });
  });

  it('refuses a route through a node that is not a neighbor, and a plan for one that is not planned', () => {
    expect(() => bundleNode({ node: 1, routes: { 3: 2 } })).toThrow('not a neighbor');
    const c = chain();
    expect(() => c.nodes.ops.setContacts(c.host('ops'), [{ node: 20, startMs: 0, endMs: 1 }])).toThrow('not a planned neighbor');
    expect(() => c.plan([5, 5])).toThrow('end after');
  });
});
