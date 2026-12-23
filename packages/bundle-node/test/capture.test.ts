// A whole network in one capture, read back with tshark: every protocol, with TLS, before and after Wireshark's own code saved the file.
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { GroundNetwork, nameClient, nameServer, NetworkCapture, timeClient, timeServer } from '@klgs/ground-network';
import type { NetworkSpec } from '@klgs/ground-network';
import { issueCertificate, tlsKeyLog } from '@klgs/ground-tls';
import { readPcapng } from '@klgs/packet-capture';
import { expect, it } from 'vitest';
import { bundleNode } from '../src/index';
import { bytes, KEY, START } from './chain';

const tshark = process.env.TSHARK, execute = promisify(execFile);
const valid = { notBefore: new Date(START - 1e8), notAfter: new Date(START + 1e10) };
const root = issueCertificate({ name: 'Capture Root', seed: new Uint8Array(32).fill(91), authority: true, ...valid }), trust = [root.cert];
const identity = (name: string, nodeId: string, seed: number) => issueCertificate({ name, nodeId, seed: new Uint8Array(32).fill(seed), issuer: root, ...valid });

function run() {
  const got: string[] = [];
  const ops = bundleNode({ node: 10, neighbors: { 20: { machine: 'station', over: 'tcpcl' } }, routes: { 30: 20 }, sign: { key: KEY }, tls: { identity: identity('ops', 'ipn:10.0', 92), trust } });
  const station = bundleNode({ node: 20, neighbors: { 30: { machine: 'uplink', over: 'ltp', planned: true } }, keys: { 10: KEY }, tls: { identity: identity('station', 'ipn:20.0', 93), trust } });
  const uplink = bundleNode({ node: 30, keys: { 10: KEY }, services: { 1: (_h, d) => { got.push(Buffer.from(d.payload).toString('hex')); } } });
  const spec: NetworkSpec = {
    sites: [{ id: 'center', router: '192.0.2.1' }, { id: 'station', router: '198.51.100.1' }, { id: 'antenna', router: '203.0.113.1' }],
    links: [{ between: ['center', 'station'], latencyMs: 20 }, { between: ['station', 'antenna'], latencyMs: 2 }],
    machines: [
      { id: 'ops', site: 'center', ip: '192.0.2.10', node: 10, apps: { bundles: ops, time: timeClient({ server: 'clock', everyMs: 16_000 }), names: nameClient({ server: 'clock', names: ['station.example'], everyMs: 20_000 }) } },
      { id: 'clock', site: 'center', ip: '192.0.2.53', apps: { time: timeServer({ referenceIp: '192.0.2.1' }), names: nameServer({ addresses: { 'station.example': '198.51.100.20' } }) } },
      { id: 'station', site: 'station', ip: '198.51.100.20', name: 'station.example', node: 20, apps: { bundles: station } },
      { id: 'uplink', site: 'antenna', ip: '203.0.113.30', node: 30, apps: { bundles: uplink } },
    ],
  };
  const capture = new NetworkCapture(spec), net = new GroundNetwork(spec, { startMs: START, seed: 5, onFrame: capture.record });
  station.setContacts(net.host('station', 'bundles'), [{ node: 30, startMs: START + 10_000, endMs: START + 90_000 }]);
  const sent = [20, 1000, 9000].map((n) => bytes(n));
  for (const payload of sent) ops.send(net.host('ops', 'bundles'), { destination: 'ipn:30.1', payload, lifetimeMs: 3_600_000 });
  net.advanceTo(START + 60_000);
  return { got, sent: sent.map((x) => Buffer.from(x).toString('hex')), capture, keys: tlsKeyLog(net.host('ops', 'bundles')) };
}

it.skipIf(!tshark)('gives tshark the same bundles as the simulation, also after tshark saved the file', async () => {
  const r = run(), folder = mkdtempSync(join(tmpdir(), 'capture-'));
  expect(r.got).toEqual(r.sent);
  const read = async (file: string, ...args: string[]): Promise<string[]> =>
    (await execute(tshark!, ['-2', '-r', file, ...args], { encoding: 'utf8', maxBuffer: 1 << 26 })).stdout.split(/\r?\n/).filter(Boolean);
  const comment = 'Pass 12, exported for training: ü';

  async function check(name: string, sites: string[] | undefined, protocols: string[]): Promise<void> {
    const file = join(folder, `${name}.pcapng`), again = join(folder, `${name}-saved.pcapng`);
    writeFileSync(file, r.capture.export({ sites, comment, tlsKeyLog: r.keys }));
    await execute(tshark!, ['-r', file, '-w', again]);
    const before = readPcapng(readFileSync(file))[0], after = readPcapng(readFileSync(again))[0];
    expect(after.comments).toEqual([comment]); expect(after.tlsKeyLog).toBe(before.tlsKeyLog);
    expect(after.packets).toEqual(before.packets);
    for (const f of [file, again]) {
      expect(await read(f, '-Y', '_ws.malformed || _ws.expert.severity >= 0x800000'), f).toEqual([]);
      const fields = ['frame.protocols', 'bpv7.create_ts.seqno', 'bpv7.canonical.data', 'bpsec.asb.ctxid'].flatMap((x) => ['-e', x]);
      const rows = (await read(f, '-T', 'fields', ...fields)).map((x) => x.split('\t'));
      expect(rows).toHaveLength(before.packets.length);
      const seen = new Set(rows.flatMap((x) => x[0].split(':')));
      expect(protocols.filter((x) => !seen.has(x)), f).toEqual([]);
      const bundles = rows.filter((x) => x[1]);
      expect([...new Set(bundles.flatMap((x) => x[1].split(',')))], f).toEqual(['1', '2', '3']);
      // Every bundle has its integrity block and every payload is the one that was sent.
      expect(bundles.every((x) => x[3]), f).toBe(true);
      const data = new Set(bundles.flatMap((x) => x[2].split(',')));
      expect(r.sent.filter((x) => !data.has(x)), f).toEqual([]);
    }
  }
  try {
    const locked = join(folder, 'locked.pcapng');
    writeFileSync(locked, r.capture.export({ sites: ['center'] }));
    // All of them end before the folder goes, also when one fails.
    const results = await Promise.allSettled([
      check('center', ['center'], ['arp', 'ntp', 'dns', 'tcp', 'tls', 'tcpcl', 'bpv7']),
      check('antenna', ['antenna'], ['arp', 'udp', 'ltp', 'bpv7']),
      check('all', undefined, ['arp', 'ntp', 'dns', 'tcp', 'tls', 'tcpcl', 'ltp', 'bpv7']),
      read(locked, '-Y', 'bpv7').then((x) => { expect(x).toEqual([]); }),
    ]);
    for (const x of results) if (x.status === 'rejected') throw x.reason;
  } finally { rmSync(folder, { recursive: true }); }
}, 60_000);
