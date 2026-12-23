import { readPcapng } from '@klgs/packet-capture';
import { describe, expect, it } from 'vitest';
import { GroundNetwork, NetworkCapture } from '../src/index';
import type { SiteFrame } from '../src/index';
import { START, twoSites } from './spec';

const frame = (ms: number, size = 100, site = 'center'): SiteFrame => ({ site, timeNs: BigInt(START + ms) * 1_000_000n, data: new Uint8Array(size).fill(ms) });
const times = (file: Uint8Array): number[] => readPcapng(file)[0].packets.map((p) => Number(p.timeNs! / 1_000_000n) - START);

describe('a network capture', () => {
  it('writes every frame of a real run, with its site and the machine names', () => {
    const spec = twoSites(), capture = new NetworkCapture(spec), frames: SiteFrame[] = [];
    new GroundNetwork(spec, { startMs: START, onFrame: (f) => { frames.push(f); capture.record(f); } }).advanceTo(START + 60_000);
    const [all, ...more] = readPcapng(capture.export({ comment: 'Grüße 1' }));
    expect(more).toEqual([]); expect(all.comments).toEqual(['Grüße 1']); expect(all.tlsKeyLog).toBe('');
    expect(all.interfaces.map((i) => i.name)).toEqual(spec.sites.map((s) => s.id));
    expect(all.names).toEqual(spec.machines.map((m) => ({ ip: m.ip, names: [m.name ?? m.id] })));
    expect(all.packets.map((p) => ({ site: all.interfaces[p.interfaceId].name, timeNs: p.timeNs, data: p.data }))).toEqual(frames);
    const [one] = readPcapng(capture.export({ sites: ['station', 'station'] }));
    expect(one.interfaces.map((i) => i.name)).toEqual(['station']); expect(one.comments).toEqual([]);
    expect(one.packets).toHaveLength(frames.filter((f) => f.site === 'station').length);
    expect(one.names).toHaveLength(spec.machines.filter((m) => m.site === 'station').length);
  });
  it('cuts out a time with both ends included', () => {
    const c = new NetworkCapture(twoSites());
    for (let i = 0; i < 6; i++) c.record(frame(i));
    expect(times(c.export({ fromMs: START + 1, toMs: START + 3 }))).toEqual([1, 2, 3]);
    expect(times(c.export({ toMs: START }))).toEqual([0]);
  });
  it('drops the oldest frames when it is full, and says so only where they are missing', () => {
    const c = new NetworkCapture(twoSites(), { maxBytes: 200 * 20 });
    for (let i = 0; i < 5000; i++) c.record(frame(i));
    expect(c.size).toBe(20);
    expect(times(c.export())).toEqual(Array.from({ length: 20 }, (_, i) => 4980 + i));
    const comments = (o: object): string[] => readPcapng(c.export(o))[0].comments;
    expect(comments({ comment: 'x' })).toEqual(['x', `Incomplete: some frames up to ${new Date(START + 4979).toISOString()} were not kept.`]);
    expect(comments({ fromMs: START + 4979 })).toHaveLength(1); expect(comments({ fromMs: START + 4980 })).toEqual([]);
    c.record(frame(6000, 10_000)); expect(c.size).toBe(0);
  });
  it('holds no more memory than its limit while it drops frames', () => {
    const maxBytes = 1500 * 1000, c = new NetworkCapture(twoSites(), { maxBytes }), held = c as unknown as { frames: (SiteFrame | null)[] };
    let most = 0;
    for (let i = 0; i < 5000; i++) {
      c.record(frame(i, 1400));
      if (i % 50 === 0) most = Math.max(most, held.frames.reduce((n, f) => n + (f?.data.length ?? 0), 0));
    }
    expect(most).toBeGreaterThan(maxBytes / 2); expect(most).toBeLessThanOrEqual(maxBytes);
    expect(held.frames.length).toBeLessThan(2500);
  });
  it('stays right when a restored network goes back in time', () => {
    const c = new NetworkCapture(twoSites(), { maxBytes: 200 * 3 });
    for (const ms of [100, 101, 102, 50, 51, 53, 52]) c.record(frame(ms));
    expect(times(c.export())).toEqual([51, 52, 53]);
    expect(readPcapng(c.export({ fromMs: START + 101 }))[0].comments).toEqual([`Incomplete: some frames up to ${new Date(START + 102).toISOString()} were not kept.`]);
  });
  it('says that frames are missing only for the sites that miss some, with the time rounded up', () => {
    const c = new NetworkCapture(twoSites(), { maxBytes: 200 * 2 }), first = frame(1);
    c.record({ ...first, timeNs: first.timeNs + 900_000n }); c.record(frame(3, 100, 'station')); c.record(frame(4, 100, 'station'));
    const comments = (...sites: string[]): string[] => readPcapng(c.export({ sites }))[0].comments;
    expect(comments('station')).toEqual([]);
    const missing = [`Incomplete: some frames up to ${new Date(START + 2).toISOString()} were not kept.`];
    expect(comments('center')).toEqual(missing); expect(comments('station', 'center')).toEqual(missing);
  });
  it('adds keys only when they are given, each line once', () => {
    const c = new NetworkCapture(twoSites());
    expect(readPcapng(c.export({ tlsKeyLog: ['A 1 2', 'B 1 2', 'A 1 2'] }))[0].tlsKeyLog).toBe('A 1 2\nB 1 2\n');
  });
  it('refuses a site, time or size that makes no sense', () => {
    const c = new NetworkCapture(twoSites());
    expect(() => c.export({ sites: ['moon'] })).toThrow('no such site: moon'); expect(() => c.export({ sites: [] })).toThrow(RangeError);
    expect(() => c.export({ fromMs: NaN })).toThrow(RangeError); expect(() => c.export({ fromMs: START + 1, toMs: START })).toThrow('the export ends before it starts'); expect(() => new NetworkCapture(twoSites(), { maxBytes: 0 })).toThrow(RangeError);
  });
});
