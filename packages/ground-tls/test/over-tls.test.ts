import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GroundNetwork, statusReporter } from '@klgs/ground-network';
import type { App, SiteFrame } from '@klgs/ground-network';
import { writePcapng } from '@klgs/packet-capture';
import { describe, expect, it } from 'vitest';
import { overTls, tlsKeyLog, tlsLog } from '../src/index';
import type { TlsOptions } from '../src/index';
import { issue, NOW, root, server } from './identities';

/** Answers every message with "ok". */
const collector: App = {
  tcp: [8443],
  data: (h, c, d) => { h.state.heard = [...((h.state.heard ?? []) as string[]), Buffer.from(d).toString().trim()]; h.write(c, new TextEncoder().encode('ok')); },
  close: (h, _, reason) => { h.state.closed = [...((h.state.closed ?? []) as string[]), reason]; },
};
function lab(o: { reporter?: Partial<TlsOptions>; plain?: boolean; loss?: number; server?: App } = {}) {
  const reporter = statusReporter({ collector: 'collector', port: 8443, everyMs: 10_000 });
  const frames: SiteFrame[] = [], options = { onFrame: (f: SiteFrame) => { frames.push(f); } };
  const spec = {
    sites: [{ id: 'a', router: '192.0.2.1' }, { id: 'b', router: '198.51.100.1' }], links: [{ between: ['a', 'b'] as [string, string], latencyMs: 20, loss: o.loss }],
    machines: [
      { id: 'reporter', site: 'a', ip: '192.0.2.10', apps: { app: o.plain ? reporter : overTls(reporter, { trust: [root.cert], serverName: 'server.example', ...o.reporter }) } },
      { id: 'collector', site: 'b', ip: '198.51.100.10', apps: { app: o.server ?? overTls(collector, { trust: [], identity: server }) } },
    ],
  };
  let net = new GroundNetwork(spec, { startMs: NOW, seed: 5, ...options });
  return {
    frames, host: (id: string) => net.host(id, 'app'),
    to: (ms: number) => net.advanceTo(NOW + ms),
    reload: () => { net = GroundNetwork.restore(spec, net.save(), options); },
  };
}

describe('a program over TLS', () => {
  it('works without changes, and the status text is not on the network', () => {
    const l = lab();
    l.to(65_000);
    const { sent, answered } = l.host('reporter').state;
    expect([sent, answered]).toEqual([7, 7]);
    expect((l.host('collector').state.heard as string[])[0]).toContain('"status":"ok"');
    expect(l.host('collector').state.closed).toEqual(Array(7).fill('finished'));
    expect(l.frames.some((f) => Buffer.from(f.data).includes('"status"'))).toBe(false);
    expect(tlsLog(l.host('collector')).map((x) => x.event)).toEqual(Array(7).fill('opened'));
    expect(tlsKeyLog(l.host('reporter'))).toHaveLength(28);
  });
  it('gives the same frames when the network is saved and restored in between', () => {
    const one = lab({ loss: 0.1 }), two = lab({ loss: 0.1 });
    one.to(40_000);
    for (let t = 9_990; t < 40_000; t += 7) { two.to(t); two.reload(); }
    two.to(40_000);
    expect(one.frames.length).toBeGreaterThan(50);
    expect(two.frames).toEqual(one.frames);
  });
  it('reports a certificate it does not trust', () => {
    const l = lab({ reporter: { trust: [issue('Another Root', { authority: true }).cert] } });
    l.to(15_000);
    expect(l.host('reporter').state).toMatchObject({ failed: 2, lastFailure: 'reset' });
    expect(tlsLog(l.host('reporter'))[0].event).toBe('failed: certificate: unknown issuer');
    expect(tlsLog(l.host('collector'))[0].event).toBe('refused by the other end: bad_certificate');
    expect(l.host('collector').state.heard).toBeUndefined();
  });
  it('fails against a program without TLS, in both directions, and against silence', () => {
    const plainServer = lab({ server: collector });
    plainServer.to(15_000);
    expect(tlsLog(plainServer.host('reporter'))[0].event).toBe('failed: not a TLS record');
    const plainClient = lab({ plain: true });
    plainClient.to(15_000);
    expect(tlsLog(plainClient.host('collector'))[0].event).toBe('failed: not a TLS record');
    const silent = lab({ server: { tcp: [8443] } });
    silent.to(45_000);
    expect(tlsLog(silent.host('reporter'))[0].event).toBe('no answer');
  });
});

const tshark = process.env.TSHARK;
it.skipIf(!tshark)('tshark decrypts a capture with the key log inside', () => {
  const l = lab(), folder = mkdtempSync(join(tmpdir(), 'ground-tls-')), file = join(folder, 'a.pcapng');
  l.to(25_000);
  try {
    writeFileSync(file, writePcapng({
      tlsKeyLog: `${tlsKeyLog(l.host('collector')).join('\n')}\n`, packets: l.frames.filter((f) => f.site === 'a').map(({ timeNs, data }) => ({ timeNs, data })),
    }));
    const read = (...args: string[]): string[] => execFileSync(tshark!, ['-2', '-r', file, '-d', 'tcp.port==8443,tls', ...args], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
    expect(read('-Y', '_ws.malformed || _ws.expert.severity >= 0x600000')).toEqual([]);
    const data = read('-Y', 'tls.app_data', '-T', 'fields', '-e', 'data.data', '-e', 'tls.segment.data').map((x) => Buffer.from(x.trim().replaceAll(',', ''), 'hex').toString());
    expect(data.filter((x) => x.includes('"status":"ok"'))).toHaveLength(3);
    expect(data.filter((x) => x === 'ok')).toHaveLength(3);
    expect(read('-Y', 'tls.handshake.type == 20').length).toBeGreaterThanOrEqual(6);
  } finally { rmSync(folder, { recursive: true }); }
}, 60_000);
