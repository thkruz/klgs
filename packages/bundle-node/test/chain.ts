import { GroundNetwork } from '@klgs/ground-network';
import type { App, Host, NetworkSpec, SiteFrame } from '@klgs/ground-network';
import { bundleNode } from '../src/index';
import type { BundleNode, NodeOptions } from '../src/index';

export const START = Date.UTC(2030, 0, 1);
export const KEY = Uint8Array.from({ length: 48 }, (_, i) => i + 1);
export const bytes = (n: number, first = 0): Uint8Array => Uint8Array.from({ length: n }, (_, i) => first + i * 7);

interface ChainOptions { loss?: number; seed?: number; ops?: Partial<NodeOptions>; station?: Partial<NodeOptions>; uplink?: Partial<NodeOptions> }

/** Control center (node 10) to station (20) over TCPCL, then to the uplink unit (30) over LTP at planned times. */
export function chain(o: ChainOptions = {}) {
  const got: { atMs: number; payload: string; sequence: string }[] = [];
  const nodes: Record<'ops' | 'station' | 'uplink', BundleNode> = {
    ops: bundleNode({ node: 10, neighbors: { 20: { machine: 'station', over: 'tcpcl' } }, routes: { 30: 20 }, sign: { key: KEY }, ...o.ops }),
    station: bundleNode({ node: 20, neighbors: { 30: { machine: 'uplink', over: 'ltp', planned: true } }, keys: { 10: KEY }, ...o.station }),
    uplink: bundleNode({
      node: 30, keys: { 10: KEY }, ...o.uplink,
      services: { 1: (h, d) => { got.push({ atMs: h.nowMs, payload: Buffer.from(d.payload).toString('hex'), sequence: d.sequence }); } },
    }),
  };
  const outsider: App = { udp: [1113] };
  const spec: NetworkSpec = {
    sites: [{ id: 'center', router: '192.0.2.1' }, { id: 'station', router: '198.51.100.1' }, { id: 'antenna', router: '203.0.113.1' }],
    links: [{ between: ['center', 'station'], latencyMs: 20, jitterMs: 5, loss: o.loss }, { between: ['station', 'antenna'], latencyMs: 2, loss: o.loss }],
    machines: [
      { id: 'ops', site: 'center', ip: '192.0.2.10', node: 10, apps: { bundles: nodes.ops } },
      { id: 'outsider', site: 'antenna', ip: '203.0.113.66', apps: { bundles: outsider } },
      { id: 'station', site: 'station', ip: '198.51.100.20', node: 20, apps: { bundles: nodes.station } },
      { id: 'uplink', site: 'antenna', ip: '203.0.113.30', node: 30, apps: { bundles: nodes.uplink } },
    ],
  };
  const frames: SiteFrame[] = [];
  const options = { onFrame: (f: SiteFrame) => { frames.push(f); } };
  let net = new GroundNetwork(spec, { startMs: START, seed: o.seed ?? 4, ...options });
  const host = (id: string): Host => net.host(id, 'bundles');
  return {
    got, frames, nodes, host,
    get net() { return net; },
    to: (ms: number) => net.advanceTo(START + ms),
    reload: () => { net = GroundNetwork.restore(spec, net.save(), options); },
    command: (payload: Uint8Array, lifetimeMs = 3_600_000) => nodes.ops.send(host('ops'), { destination: 'ipn:30.1', payload, lifetimeMs }),
    plan: (...times: [number, number][]) => nodes.station.setContacts(host('station'), times.map(([a, b]) => ({ node: 30, startMs: START + a, endMs: START + b }))),
    actions: (id: 'ops' | 'station' | 'uplink') => nodes[id].log(host(id)).map((r) => (r.reason ? `${r.action}: ${r.reason}` : r.action)),
  };
}
