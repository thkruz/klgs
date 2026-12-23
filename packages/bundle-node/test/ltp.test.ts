// A node against a program that writes raw LTP segments. Section numbers are from RFC 5326.
import { decodeLtp, encodeLtp } from '@klgs/bundle-protocol';
import type { DataSegment, LtpSegment } from '@klgs/bundle-protocol';
import { GroundNetwork } from '@klgs/ground-network';
import type { App } from '@klgs/ground-network';
import { describe, expect, it } from 'vitest';
import { bundleNode } from '../src/index';

function sender() {
  const node = bundleNode({ node: 1, neighbors: { 2: { machine: 'raw', over: 'ltp' } } });
  const heard: LtpSegment[] = [];
  const raw: App = { udp: [1113], datagram: (_, d) => { heard.push(decodeLtp(d.data)); } };
  const net = new GroundNetwork({
    sites: [{ id: 'lab', router: '192.0.2.1' }], links: [],
    machines: [{ id: 'node', site: 'lab', ip: '192.0.2.10', apps: { app: node } }, { id: 'raw', site: 'lab', ip: '192.0.2.20', apps: { app: raw } }],
  }, { startMs: Date.UTC(2030, 0, 1) });
  const h = net.host('node', 'app');
  node.send(h, { destination: 'ipn:2.1', payload: new Uint8Array(5000), lifetimeMs: 1e6 });
  net.advanceTo(net.nowMs + 100);
  const data = heard.filter((s): s is DataSegment => s.kind === 'data');
  const size = Math.max(...data.map((s) => s.offset + s.data.length));
  return {
    heard, size,
    report: (serial: number, lower: number, upper: number, checkpoint = 0) => {
      const from = heard.length;
      net.host('raw', 'app').sendTo('node', 1113, encodeLtp({
        kind: 'report', session: data[0].session, serial, checkpoint, lower, upper, claims: [{ offset: 0, length: Math.min(1400, upper - lower) }],
      }), 1113);
      net.advanceTo(net.nowMs + 100);
      return heard.slice(from).map((s) => s.kind);
    },
    stored: () => node.stored(h),
    log: () => node.log(h).map((r) => r.reason ?? r.action),
  };
}

describe('the LTP sender', () => {
  it('is done only when all reports together claim the whole block (6.12)', () => {
    const s = sender();
    expect(s.report(1, 0, 1400)).toEqual(['report-ack']);
    expect([s.stored(), s.log()]).toEqual([1, ['created']]);
    for (let at = 1400, serial = 2; at < s.size; at += 1400) s.report(serial++, at, Math.min(at + 1400, s.size));
    expect([s.stored(), s.log()]).toEqual([0, ['created', 'forwarded']]);
  });

  it('answers a repeated report, and sends the data for it once (6.13)', () => {
    const s = sender();
    expect(s.report(1, 0, s.size)).toEqual(['report-ack', 'data', 'data', 'data']);
    expect(s.report(1, 0, s.size)).toEqual(['report-ack']);
  });

  it('gives up when the reports never get better (6.13)', () => {
    const s = sender();
    let serial = 1;
    while (serial < 60 && !s.heard.some((x) => x.kind === 'cancel')) s.report(serial++, 0, s.size);
    expect(serial).toBeLessThan(60);
    expect([s.stored(), s.log().at(-1)]).toEqual([1, 'too many reports']);
  });
});
