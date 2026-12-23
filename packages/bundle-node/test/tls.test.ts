// TCPCL sessions with TLS. Section numbers are from RFC 9174.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeTcpcl } from '@klgs/bundle-protocol';
import { GroundNetwork } from '@klgs/ground-network';
import type { App, Host } from '@klgs/ground-network';
import { issueCertificate, tlsKeyLog, tlsLog } from '@klgs/ground-tls';
import type { CertificateOptions, Identity } from '@klgs/ground-tls';
import { writePcapng } from '@klgs/packet-capture';
import { describe, expect, it } from 'vitest';
import { bundleNode } from '../src/index';
import type { NodeTls } from '../src/index';
import { bytes, chain, START } from './chain';

let seeds = 0;
const issue = (name: string, o: Partial<CertificateOptions> = {}): Identity =>
  issueCertificate({ name, seed: new Uint8Array(32).fill(++seeds), notBefore: new Date(START - 1e8), notAfter: new Date(START + 1e10), ...o });
const root = issue('Bundle Root', { authority: true }), trust = [root.cert];
const ops: NodeTls = { identity: issue('ops', { nodeId: 'ipn:10.0', issuer: root }), trust }, station: NodeTls = { identity: issue('station', { nodeId: 'ipn:20.0', issuer: root }), trust };
const secure = (o: { ops?: NodeTls; station?: NodeTls; loss?: number; seed?: number }) => {
  const c = chain({ loss: o.loss, seed: o.seed, ops: { tls: o.ops }, station: { tls: o.station } });
  c.plan([0, 3_000_000]);
  return c;
};
const events = (h: Host): string[] => tlsLog(h).map((x) => x.event);
const payload = bytes(40_000), hex = Buffer.from(payload).toString('hex');

describe('with TLS on both nodes', () => {
  it('delivers a command, and only the contact headers are readable between the sites', () => {
    const c = secure({ ops, station });
    c.command(payload); c.to(60_000);
    expect(c.got.map((x) => x.payload)).toEqual([hex]);
    expect(events(c.host('station'))).toEqual(['opened']);
    expect(tlsKeyLog(c.host('station'))).toEqual(tlsKeyLog(c.host('ops')));
    const between = c.frames.filter((f) => f.site === 'center').map((f) => Buffer.from(f.data));
    expect(between.some((f) => f.includes('dtn!'))).toBe(true);
    expect(between.some((f) => f.includes('ipn:') || f.includes(Buffer.from(payload.slice(5000, 5020))))).toBe(false);
  });
  it('loses nothing and gives nothing twice with power cuts and lost packets, also when saved in between', () => {
    for (let seed = 1; seed <= 8; seed++) {
      const c = secure({ ops, station, loss: 0.1, seed });
      for (let i = 0; i < 4; i++) c.command(bytes(3000, i));
      for (let t = 1; t <= 6; t++) { c.to(t * 700); c.reload(); const id = t % 2 ? 'station' : 'ops'; c.net.setPower(id, false); c.to(t * 700 + 300); c.net.setPower(id, true); }
      c.to(900_000);
      expect(c.got.map((x) => x.sequence).sort(), `seed ${seed}`).toEqual(['1', '2', '3', '4']);
    }
  }, 60_000);
});

describe('a session is refused', () => {
  const other = issue('Another Root', { authority: true });
  const cases: [string, NodeTls | undefined, NodeTls | undefined, string][] = [
    ['when the other node offers no TLS', ops, undefined, 'the other node does not offer TLS'],
    ['when the certificate is for another node (4.4.4.3)', ops, { trust, identity: issue('station', { nodeId: 'ipn:99.0', issuer: root }) }, 'the certificate is not for ipn:20.0'],
    ['when the certificate has no node id', ops, { trust, identity: issue('station', { issuer: root }) }, 'TLS failed: certificate: for another purpose'],
    ['when the authority is unknown', ops, { trust, identity: issue('station', { nodeId: 'ipn:20.0', issuer: other }) }, 'TLS failed: certificate: unknown issuer (ipn:20.0)'],
    ['when the station does not know the authority', ops, { ...station, trust: [other.cert] }, 'TLS refused by the other node: bad_certificate'],
  ];
  it.each(cases)('%s', (_, a, b, reason) => {
    const c = secure({ ops: a, station: b });
    c.command(bytes(20)); c.to(5_000);
    expect(c.actions('ops')).toContain(`retry: ${reason}`);
    expect(events(c.host('ops'))).toContain(reason);
    c.to(60_000);
    expect(c.got).toEqual([]);
  });
  it('by the station when it needs TLS and the sender has none', () => {
    const c = secure({ station });
    c.command(bytes(20)); c.to(60_000);
    expect(c.got).toEqual([]);
    expect(events(c.host('station'))[0]).toBe('the other node does not offer TLS');
  });
});

it('goes on without TLS when it is not required', () => {
  const c = secure({ ops: { ...ops, required: false } });
  c.command(bytes(20)); c.to(60_000);
  expect(c.got).toHaveLength(1); expect(events(c.host('ops'))).toEqual([]);
});

it('does not take messages that come before TLS', () => {
  const node = bundleNode({ node: 20, tls: station });
  const raw: App = { open: (h, c) => { h.write(c, Uint8Array.from([...encodeTcpcl({ kind: 'contact', canTls: true }), ...encodeTcpcl({ kind: 'keepalive' })])); }, close: (h, _, reason) => { h.state.closed = reason; } };
  const net = new GroundNetwork({
    sites: [{ id: 'lab', router: '192.0.2.1' }], links: [],
    machines: [{ id: 'node', site: 'lab', ip: '192.0.2.10', apps: { app: node } }, { id: 'raw', site: 'lab', ip: '192.0.2.20', apps: { app: raw } }],
  }, { startMs: START });
  net.host('raw', 'app').connect('node', 4556);
  net.advanceTo(START + 1000);
  expect(net.host('raw', 'app').state.closed).toBe('finished');
});

it('ends a session that does not become ready, however often a byte comes', () => {
  const node = bundleNode({ node: 20, tls: station });
  // A TLS record of 16,000 bytes that never gets complete.
  const slow: App = {
    open: (h, c) => { h.write(c, encodeTcpcl({ kind: 'contact', canTls: true })); h.after(5000, 'byte', c); h.after(1000, 'head', c); },
    timer: (h, name, c) => { h.write(c as number, name === 'head' ? Uint8Array.of(22, 3, 1, 62, 128) : Uint8Array.of(1)); if (name === 'byte') h.after(5000, 'byte', c); },
    close: (h) => { h.state.closedMs = h.nowMs - START; },
  };
  const net = new GroundNetwork({
    sites: [{ id: 'lab', router: '192.0.2.1' }], links: [],
    machines: [{ id: 'node', site: 'lab', ip: '192.0.2.10', apps: { app: node } }, { id: 'raw', site: 'lab', ip: '192.0.2.20', apps: { app: slow } }],
  }, { startMs: START });
  net.host('raw', 'app').connect('node', 4556);
  net.advanceTo(START + 600_000);
  expect(net.host('raw', 'app').state.closedMs).toBeLessThan(61_000);
});

const tshark = process.env.TSHARK;
it.skipIf(!tshark)('tshark reads the bundles with the key log, and not without it', () => {
  const c = secure({ ops, station }), folder = mkdtempSync(join(tmpdir(), 'bundle-tls-'));
  for (const n of [20, 1000, 40_000]) c.command(bytes(n));
  c.to(100_000);
  const packets = c.frames.filter((f) => f.site === 'center').map(({ timeNs, data }) => ({ timeNs, data }));
  const read = (keys: boolean, ...args: string[]): string[] => {
    const file = join(folder, `${keys}.pcapng`);
    writeFileSync(file, writePcapng({ packets, tlsKeyLog: keys ? `${tlsKeyLog(c.host('ops')).join('\n')}\n` : undefined }));
    return execFileSync(tshark!, ['-2', '-r', file, ...args], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
  };
  try {
    const sequences = ['-Y', 'bpv7', '-T', 'fields', '-e', 'bpv7.create_ts.seqno'];
    expect(read(true, ...sequences).flatMap((x) => x.split(','))).toEqual(['1', '2', '3']);
    expect(read(false, ...sequences)).toEqual([]);
    expect(read(true, '-Y', '_ws.malformed || _ws.expert.severity >= 0x800000')).toEqual([]);
  } finally { rmSync(folder, { recursive: true }); }
}, 60_000);

describe('switches', () => {
  it('turns TLS off and on for the next sessions, also through a power cut', () => {
    const c = secure({ ops, station }), set = (mode: 'off' | 'optional' | 'required', ...ids: ('ops' | 'station')[]) => { for (const id of ids) c.nodes[id].setTls(c.host(id), mode); };
    const clear = () => c.frames.some((f) => f.site === 'center' && Buffer.from(f.data).includes('clear text')), text = (s: string) => new TextEncoder().encode(s);
    c.command(text('clear text 1')); c.to(2000); expect([c.got.length, clear()]).toEqual([1, false]);
    set('off', 'ops', 'station'); c.command(text('clear text 2')); c.to(4000); expect([c.got.length, clear()]).toEqual([2, true]);
    c.net.setPower('station', false); c.net.setPower('station', true); c.command(text('clear text 3')); c.to(60_000); expect(c.got).toHaveLength(3);
    set('required', 'station'); c.command(text('clear text 4')); c.to(80_000); expect(c.got).toHaveLength(3); // the station refuses a session without TLS
    set('optional', 'station'); c.to(100_000); expect(c.got).toHaveLength(4);
    c.frames.length = 0; set('required', 'ops', 'station'); c.command(text('clear text 5')); c.to(120_000);
    expect(c.got).toHaveLength(5); expect(clear()).toBe(false);
  });
  it('sends a bundle again when the rule changes on its way, and delivers it once', () => {
    const c = secure({ ops, station }); c.command(bytes(200_000)); c.to(100); c.nodes.ops.setTls(c.host('ops'), 'optional'); c.to(60_000);
    expect(c.actions('ops')).toContain('retry: the TLS rule changed'); expect(c.got).toHaveLength(1);
  });
  it('needs a certificate for TLS', () => { const c = chain(); expect(() => c.nodes.ops.setTls(c.host('ops'), 'required')).toThrow(/no certificate/); });
  it('takes a copy as a new bundle only when it is told to', () => {
    const c = chain(); c.plan([0, 3_000_000]); const send = () => c.nodes.ops.send(c.host('ops'), { destination: 'ipn:30.1', payload: bytes(9), lifetimeMs: 600_000, createdMs: START, sequence: 7 });
    send(); c.to(5000); send(); c.to(10_000); expect(c.got).toHaveLength(1); expect(c.actions('station')).toContain('dropped: duplicate');
    for (const id of ['station', 'uplink'] as const) c.nodes[id].setDropCopies(c.host(id), false);
    c.reload(); send(); c.to(15_000); expect(c.got).toHaveLength(2);
    for (const id of ['station', 'uplink'] as const) c.nodes[id].setDropCopies(c.host(id), true);
    send(); c.to(20_000); expect(c.got).toHaveLength(2);
  });
});
