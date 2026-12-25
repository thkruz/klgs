import { randomBytes } from 'node:crypto';
import { bundleNode } from '@klgs/bundle-node';
import type { BundleRecord, IntegrityCheck, SendOptions, TlsMode } from '@klgs/bundle-node';
import { GroundNetwork, NetworkCapture, nameClient, nameServer, statusCollector, statusReporter, timeClient, timeServer } from '@klgs/ground-network';
import type { App, Host, NetworkSpec, SiteFrame } from '@klgs/ground-network';
import { issueCertificate, tlsKeyLog } from '@klgs/ground-tls';
import type { NetworkView } from '@klgs/mission/api';
import { NO_RESPONSE_MS } from '@klgs/mission/systems/timeline';

/** Node numbers of the machines that carry commands. */
const NODE = { ops: 10, gateway: 20, uplink: 30 };
/** Service number at the uplink for each craft. */
const SERVICE = { sim: 1, phone: 2 } as const;
export type NetworkTarget = keyof typeof SERVICE;
export interface LineQuality { latencyMs: number; jitterMs: number; loss: number }
/** The line between mission control and the station when nothing is wrong with it. */
const LINE = { latencyMs: 20, jitterMs: 3, loss: 0 };
/** Lines of the bundle log in the state message. */
const RECENT = 20;
const DAY_MS = 86_400_000;

/** What the machines check. At the start everything is on. */
export interface NetworkProtection {
  /** Signatures of the bundles, at the gateway and the uplink. */
  integrity: IntegrityCheck;
  /** TLS between mission control and the gateway. */
  tls: TlsMode;
  /** The gateway and the uplink drop a bundle that they already had. */
  dropCopies: boolean;
}

/** An error of the host program must not stop the ground server. */
function guarded<A extends unknown[]>(what: string, f: (...a: A) => void): (...a: A) => void {
  return (...a) => { try { f(...a); } catch (e) { console.error(`${what}:`, e); } };
}
/** The same program, but its errors stay here. The port lists are the ones of the program, so it can still change them. */
function guardedApp(name: string, app: App): App {
  const g: App = { udp: app.udp, tcp: app.tcp };
  if (app.start) g.start = guarded(name, (h) => app.start!(h));
  if (app.datagram) g.datagram = guarded(name, (h, d) => app.datagram!(h, d));
  if (app.open) g.open = guarded(name, (h, c, peer, incoming) => app.open!(h, c, peer, incoming));
  if (app.data) g.data = guarded(name, (h, c, d) => app.data!(h, c, d));
  if (app.close) g.close = guarded(name, (h, c, reason) => app.close!(h, c, reason));
  if (app.timer) g.timer = guarded(name, (h, n, v) => app.timer!(h, n, v));
  return g;
}

/** What a program that runs the server adds to the network. */
export interface NetworkExtras {
  /** More programs for the machines, by machine and then by name. */
  apps?: Record<string, Record<string, App>>;
  /** Gets every frame. It runs inside a step of the network and must not call it. An error in it, or in a program, is logged and the network goes on. */
  onFrame?(frame: SiteFrame): void;
}

export interface CommandNetworkOptions extends NetworkExtras {
  startMs: number;
  /**
   * A command came out of the network at the uplink. `connection` is the one it was sent for, and undefined for a command that did not
   * come from `send`, or came a second time. Called between two steps of the network, never from inside one.
   */
  onUplink(target: NetworkTarget, bytes: Uint8Array, connection: unknown): void;
  onRecord?(machine: string, record: BundleRecord): void;
}

/** Makes the network of a ground session, which gives what the network needs from it. */
export type NetworkFactory = (o: Omit<CommandNetworkOptions, keyof NetworkExtras>) => CommandNetwork;
/** The option `network` of a ground session. */
export const commandNetwork = (extras: NetworkExtras = {}): NetworkFactory => (o) => new CommandNetwork({ ...extras, ...o });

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
  private readonly gateway;
  private readonly uplink;
  private protect: NetworkProtection = { integrity: 'require', tls: 'required', dropCopies: true };
  private lineUp = true;
  private quality: LineQuality = { ...LINE };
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
    this.gateway = bundleNode({ node: NODE.gateway, neighbors: { [NODE.uplink]: { machine: 'uplink', over: 'ltp' } }, keys, tls: tls('gateway', NODE.gateway), retryMs: 2000, onRecord: onRecord('gateway') });
    this.uplink = bundleNode({ node: NODE.uplink, keys, services: { [SERVICE.sim]: arrive('sim'), [SERVICE.phone]: arrive('phone') }, onRecord: onRecord('uplink') });
    const ip = { ops: '192.0.2.10', services: '192.0.2.53', gateway: '198.51.100.20', uplink: '198.51.100.30' };
    const names = { ops: 'ops.control.test', services: 'services.control.test', gateway: 'gateway.station.test', uplink: 'uplink.station.test' };
    const routine = (name: string, everyMs: number) => ({
      time: timeClient({ server: 'services', everyMs: 64_000 }), names: nameClient({ server: 'services', names: [names.services], everyMs: 120_000 }),
      ...(name === 'services' ? {} : { status: statusReporter({ collector: 'services', port: 8443, everyMs }) }),
    });
    const more = (machine: string) => Object.fromEntries(Object.entries(o.apps?.[machine] ?? {}).map(([name, app]) => [name, guardedApp(`program ${name} on ${machine}`, app)]));
    const onFrame = o.onFrame && guarded('frame listener', (f: SiteFrame) => o.onFrame!(f));
    this.spec = {
      sites: [{ id: 'control', router: '192.0.2.1' }, { id: 'station', router: '198.51.100.1' }],
      links: [{ between: ['control', 'station'], ...LINE }],
      machines: [
        { id: 'ops', site: 'control', ip: ip.ops, name: names.ops, node: NODE.ops, apps: { ...more('ops'), bundles: this.ops, ...routine('ops', 30_000) } },
        { id: 'services', site: 'control', ip: ip.services, name: names.services, apps: { ...more('services'), time: timeServer({ referenceIp: '192.0.2.1' }), names: nameServer({ addresses: Object.fromEntries(Object.entries(names).map(([id, n]) => [n, ip[id as keyof typeof ip]])) }), status: statusCollector({ port: 8443 }) } },
        { id: 'gateway', site: 'station', ip: ip.gateway, name: names.gateway, node: NODE.gateway, apps: { ...more('gateway'), bundles: this.gateway, ...routine('gateway', 30_000) } },
        { id: 'uplink', site: 'station', ip: ip.uplink, name: names.uplink, node: NODE.uplink, apps: { ...more('uplink'), bundles: this.uplink, ...routine('uplink', 45_000) } },
      ],
    };
    this.recorder = new NetworkCapture(this.spec);
    this.net = new GroundNetwork(this.spec, { startMs: o.startMs, seed: randomBytes(4).readUInt32LE(), onFrame: (f) => { this.recorder.record(f); onFrame?.(f); } });
    this.startMs = this.atMs = this.clockMs = o.startMs;
  }

  /** Puts a command on its way. It expires when the console reports that no answer came, so it cannot run later than that. False: the operations machine is off, and the command is lost. */
  send(target: NetworkTarget, bytes: Uint8Array, nowMs: number, connection: unknown): boolean {
    this.tick(nowMs);
    if (!this.isOn('ops')) return false;
    this.underway.push({ target, bytes, connection, untilMs: this.atMs + NO_RESPONSE_MS });
    this.ops.send(this.net.host('ops', 'bundles'), { destination: `ipn:${NODE.uplink}.${SERVICE[target]}`, payload: bytes, lifetimeMs: NO_RESPONSE_MS });
    return true;
  }

  /** Puts a bundle on its way from the operations machine that is not a command of this ground: signed as all others, with the fields of the caller. False when that machine is off. */
  sendBundle(target: NetworkTarget, bundle: Omit<SendOptions, 'destination'>, nowMs: number): boolean {
    this.tick(nowMs);
    if (!this.isOn('ops')) return false;
    this.ops.send(this.net.host('ops', 'bundles'), { ...bundle, destination: `ipn:${NODE.uplink}.${SERVICE[target]}` });
    return true;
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
  setLine(up: boolean) { this.net.setLink('control', 'station', up); this.lineUp = up; }
  get line(): boolean { return this.lineUp; }

  /** Longest delay of the line, with its random part. After it is made shorter, what is on the way still arrives first, so a longer one would block the line. */
  static readonly MAX_LINE_DELAY_MS = 5000;
  /** The delay of the line one way, how much more a packet can take, and the part of the packets that it loses. A command that arrives too late is dropped as after a cut. */
  setLineQuality(q: Partial<LineQuality>) { const now = { ...this.quality, ...q }; if (now.latencyMs + now.jitterMs > CommandNetwork.MAX_LINE_DELAY_MS) throw new RangeError(`a delay of at most ${CommandNetwork.MAX_LINE_DELAY_MS} ms`); this.net.setLinkQuality('control', 'station', now); this.quality = now; }
  get lineQuality(): LineQuality { return { ...this.quality }; }

  /** Switches a machine off or on. */
  setPower(machine: string, on: boolean) { this.net.setPower(machine, on); }
  isOn(machine: string): boolean { return this.net.isOn(machine); }
  /** Lets the caller act as one of its programs in `apps`. Get it again after a power cut. */
  host(machine: string, app: string): Host { return this.net.host(machine, app); }

  get protection(): NetworkProtection { return { ...this.protect }; }
  /** Works for a machine that is off too: it has the new rules when it starts. */
  setProtection(p: Partial<NetworkProtection>) {
    const was = this.protect, now = { ...was, ...p }, host = (m: string) => this.net.host(m, 'bundles');
    for (const [m, node] of [['gateway', this.gateway], ['uplink', this.uplink]] as const) { node.setCheck(host(m), now.integrity); node.setDropCopies(host(m), now.dropCopies); }
    // This ends the open sessions, so only when it is a change.
    if (now.tls !== was.tls) for (const [m, node] of [['ops', this.ops], ['gateway', this.gateway]] as const) node.setTls(host(m), now.tls);
    this.protect = now;
  }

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
   * older. After the clock of the computer was set back, `toMs` is right for times since the first `tick` that saw it.
   */
  capture(o: { site?: string; withKeys?: boolean; comment?: string; toMs?: number } = {}): Uint8Array {
    const tlsLines = o.withKeys ? ['ops', 'gateway'].flatMap((m) => tlsKeyLog(this.net.host(m, 'bundles'))) : undefined;
    return this.recorder.export({ sites: o.site ? [o.site] : undefined, comment: o.comment, toMs: o.toMs === undefined ? undefined : o.toMs + this.atMs - this.clockMs, tlsKeyLog: tlsLines && [...new Set(tlsLines)] });
  }
}
