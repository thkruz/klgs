import { randomBytes } from 'node:crypto';
import { bundleNode } from '@klgs/bundle-node';
import type { BundleRecord } from '@klgs/bundle-node';
import { GroundNetwork, NetworkCapture, nameClient, nameServer, statusCollector, statusReporter, timeClient, timeServer } from '@klgs/ground-network';
import type { NetworkSpec } from '@klgs/ground-network';
import { issueCertificate, tlsKeyLog } from '@klgs/ground-tls';
import type { NetworkView } from '@klgs/mission/api';
import { NO_RESPONSE_MS } from '@klgs/mission/systems/timeline';

/** Node numbers of the machines that carry commands. */
const NODE = { ops: 10, gateway: 20, uplink: 30 };
/** Service number at the uplink for each craft. */
const SERVICE = { sim: 1, phone: 2 } as const;
export type NetworkTarget = keyof typeof SERVICE;
/** Lines of the bundle log in the state message. */
const RECENT = 20;
const DAY_MS = 86_400_000;

export interface CommandNetworkOptions {
  startMs: number;
  /**
   * A command came out of the network at the uplink. `connection` is the one it was sent for. Called between two steps of the network,
   * never from inside one.
   */
  onUplink(target: NetworkTarget, bytes: Uint8Array, connection: unknown): void;
  onRecord?(machine: string, record: BundleRecord): void;
}

/**
 * The simulated machines between mission control and the antenna. A command leaves the operations machine as a signed bundle, goes to
 * the gateway of the station over TCPCL with TLS, and from there to the uplink over LTP. Nothing here opens a real connection. The
 * keys are new for each run and are not saved: after a restart the network starts empty.
 */
export class CommandNetwork {
  private readonly spec: NetworkSpec;
  private readonly net: GroundNetwork;
  private readonly recorder: NetworkCapture;
  private readonly ops;
  /** When the network started, in computer time. There is no traffic from before. */
  readonly startMs: number;
  /** Time of the network, and the time of the computer when it was set. */
  private atMs: number;
  private clockMs: number;
  private readonly recent: NetworkView['bundles'] = [];
  /** Commands on their way, oldest first. */
  private underway: { target: NetworkTarget; bytes: Uint8Array; connection: unknown; untilMs: number }[] = [];
  private arrived: { target: NetworkTarget; bytes: Uint8Array }[] = [];

  constructor(private readonly o: CommandNetworkOptions) {
    const validity = { notBefore: new Date(o.startMs - DAY_MS), notAfter: new Date(o.startMs + 365 * DAY_MS) };
    const root = issueCertificate({ name: 'Ground Network Root', authority: true, seed: randomBytes(32), ...validity }), trust = [root.cert];
    const tls = (name: string, node: number) => ({ identity: issueCertificate({ name, nodeId: `ipn:${node}.0`, issuer: root, seed: randomBytes(32), ...validity }), trust });
    const key = new Uint8Array(randomBytes(32)), keys = { [NODE.ops]: key };
    const onRecord = (machine: string) => (_: unknown, r: BundleRecord) => {
      this.recent.push({ atMs: r.atMs, machine, action: r.action, reason: r.reason ?? null, over: r.over ?? null, source: r.bundle?.source ?? null, destination: r.bundle?.destination ?? null, sequence: r.bundle?.sequence ?? null, integrity: r.bundle?.integrity ?? null, bytes: r.bytes });
      if (this.recent.length > RECENT) this.recent.shift();
      o.onRecord?.(machine, r);
    };
    const arrive = (target: NetworkTarget) => (_: unknown, d: { payload: Uint8Array }) => { this.arrived.push({ target, bytes: d.payload }); };
    this.ops = bundleNode({
      node: NODE.ops, neighbors: { [NODE.gateway]: { machine: 'gateway', over: 'tcpcl' } }, routes: { [NODE.uplink]: NODE.gateway }, sign: { key },
      tls: tls('ops', NODE.ops), retryMs: 2000, onRecord: onRecord('ops'),
    });
    const gateway = bundleNode({ node: NODE.gateway, neighbors: { [NODE.uplink]: { machine: 'uplink', over: 'ltp' } }, keys, tls: tls('gateway', NODE.gateway), retryMs: 2000, onRecord: onRecord('gateway') });
    const uplink = bundleNode({ node: NODE.uplink, keys, services: { [SERVICE.sim]: arrive('sim'), [SERVICE.phone]: arrive('phone') }, onRecord: onRecord('uplink') });
    const ip = { ops: '192.0.2.10', services: '192.0.2.53', gateway: '198.51.100.20', uplink: '198.51.100.30' };
    const names = { ops: 'ops.control.test', services: 'services.control.test', gateway: 'gateway.station.test', uplink: 'uplink.station.test' };
    const routine = (name: string, everyMs: number) => ({
      time: timeClient({ server: 'services', everyMs: 64_000 }), names: nameClient({ server: 'services', names: [names.services], everyMs: 120_000 }),
      ...(name === 'services' ? {} : { status: statusReporter({ collector: 'services', port: 8443, everyMs }) }),
    });
    this.spec = {
      sites: [{ id: 'control', router: '192.0.2.1' }, { id: 'station', router: '198.51.100.1' }],
      links: [{ between: ['control', 'station'], latencyMs: 20, jitterMs: 3 }],
      machines: [
        { id: 'ops', site: 'control', ip: ip.ops, name: names.ops, node: NODE.ops, apps: { bundles: this.ops, ...routine('ops', 30_000) } },
        { id: 'services', site: 'control', ip: ip.services, name: names.services, apps: { time: timeServer({ referenceIp: '192.0.2.1' }), names: nameServer({ addresses: Object.fromEntries(Object.entries(names).map(([id, n]) => [n, ip[id as keyof typeof ip]])) }), status: statusCollector({ port: 8443 }) } },
        { id: 'gateway', site: 'station', ip: ip.gateway, name: names.gateway, node: NODE.gateway, apps: { bundles: gateway, ...routine('gateway', 30_000) } },
        { id: 'uplink', site: 'station', ip: ip.uplink, name: names.uplink, node: NODE.uplink, apps: { bundles: uplink, ...routine('uplink', 45_000) } },
      ],
    };
    this.recorder = new NetworkCapture(this.spec);
    this.net = new GroundNetwork(this.spec, { startMs: o.startMs, seed: randomBytes(4).readUInt32LE(), onFrame: this.recorder.record });
    this.startMs = this.atMs = this.clockMs = o.startMs;
  }

  /** Puts a command on its way. It expires when the console reports that no answer came, so it cannot run later than that. */
  send(target: NetworkTarget, bytes: Uint8Array, nowMs: number, connection: unknown) {
    this.tick(nowMs);
    this.underway.push({ target, bytes, connection, untilMs: this.atMs + NO_RESPONSE_MS });
    this.ops.send(this.net.host('ops', 'bundles'), { destination: `ipn:${NODE.uplink}.${SERVICE[target]}`, payload: bytes, lifetimeMs: NO_RESPONSE_MS });
  }

  /** Runs the network up to the time now. When the clock of the computer was set back, the network goes on from its own time: commands must not stop. */
  tick(nowMs: number) {
    this.atMs += Math.max(0, nowMs - this.clockMs);
    this.clockMs = nowMs;
    this.net.advanceTo(this.atMs);
    const out = this.arrived; this.arrived = [];
    for (const a of out) {
      const at = this.underway.findIndex((u) => u.target === a.target && u.bytes.length === a.bytes.length && u.bytes.every((b, i) => b === a.bytes[i]));
      this.o.onUplink(a.target, a.bytes, at < 0 ? undefined : this.underway.splice(at, 1)[0].connection);
    }
    this.underway = this.underway.filter((u) => this.atMs <= u.untilMs);
  }

  /** A command for this connection has not reached the uplink yet and can still do so. */
  busy(target: NetworkTarget, connection: unknown): boolean { return this.underway.some((u) => u.target === target && u.connection === connection); }

  /** Cuts or repairs the line between mission control and the station. */
  setLine(up: boolean) { this.net.setLink('control', 'station', up); }

  view(): NetworkView {
    return {
      machines: this.spec.machines.map((m) => ({ id: m.id, site: m.site, ip: m.ip, name: m.name ?? null, node: m.node ?? null })),
      frames: this.recorder.size, bundles: [...this.recent],
    };
  }

  /** Sites that `capture` takes. */
  get sites(): string[] { return this.spec.sites.map((s) => s.id); }
  /**
   * PCAPNG of the frames of one site, or of all, up to `toMs` in computer time. With `withKeys`, whoever has the file can read the TLS
   * sessions in it, also in a longer capture. There is no start time: a session can only be read with its first frames, which can be much
   * older. After the clock of the computer was set back, `toMs` is right for times since then.
   */
  capture(o: { site?: string; withKeys?: boolean; comment?: string; toMs?: number } = {}): Uint8Array {
    const tlsLines = o.withKeys ? ['ops', 'gateway'].flatMap((m) => tlsKeyLog(this.net.host(m, 'bundles'))) : undefined;
    return this.recorder.export({ sites: o.site ? [o.site] : undefined, comment: o.comment, toMs: o.toMs === undefined ? undefined : o.toMs + this.atMs - this.clockMs, tlsKeyLog: tlsLines && [...new Set(tlsLines)] });
  }
}
