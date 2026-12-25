import { arpReply, arpRequest } from '@klgs/packet-capture';
import { checkSpec, isIp, isLinkQuality, network } from './check-spec';
import { frameOf, MAX_DATAGRAM } from './packet';
import type { Packet } from './packet';
import { fromText, toText } from './save';
import { openConnection, pump, receive, refuse, retry } from './tcp';
import type { Connection, TcpHost } from './tcp';
import type { App, Host, Json, Link, LinkQuality, Machine, NetworkOptions, NetworkSpec, Site } from './types';

// All times inside are whole microseconds since 1970.
const LAN_US = 100;
const ARP_KEPT_US = 300_000_000;
const FIRST_DYNAMIC_PORT = 49152;

type Event =
  | { kind: 'wire'; site: string; via: string; to: string; packet: Packet }
  | { kind: 'arp'; site: string; sender: string; target: string; reply: boolean }
  | { kind: 'route'; site: string; packet: Packet }
  | { kind: 'arrive'; machine: string; packet: Packet }
  | { kind: 'retry'; machine: string; boot: number; connection: number; timer: number }
  | { kind: 'timer'; machine: string; boot: number; app: string; name: string; value: Json };
interface Queued { atUs: number; order: number; event: Event }

/** Everything about a machine that changes. */
interface Running {
  on: boolean;
  /** Goes up with each start, so timers from before a power cut have no effect. */
  boot: number;
  packetId: number;
  /** Programs that wait for answers on a port of their own. */
  bound: Record<number, string>;
  connections: Connection[];
  states: Record<string, Record<string, Json>>;
}

interface Saved {
  version: 1;
  nowUs: number;
  random: number;
  order: number;
  nextConnection: number;
  queue: Queued[];
  machines: Record<string, Running>;
  /** Links that are cut. */
  cut: string[];
  /** Links whose delay or loss is not that of the description. Absent in older files. */
  quality?: Record<string, LinkQuality>;
  /** Addresses that each station or router knows, and from when. */
  arp: Record<string, { fromUs: number; untilUs: number }>;
  /** When the last packet leaves or arrives on a path. The next one is always later. */
  last: Record<string, number>;
}

const linkKey = (a: string, b: string): string => [a, b].sort().join('|');

/**
 * A ground network that runs in simulated time. The same input gives the same frames.
 * Nothing happens between calls: move the time with `advanceTo`.
 */
export class GroundNetwork {
  private s: Saved;
  private readonly sites: Map<string, Site>;
  private readonly machines: Map<string, Machine>;
  private readonly byIp: Map<string, Machine>;
  private readonly links: Map<string, Link>;
  private readonly onFrame?: NetworkOptions['onFrame'];
  /** A program or `onFrame` is at work, and an event can be half done. */
  private running = false;

  constructor(spec: NetworkSpec, options: NetworkOptions) {
    checkSpec(spec);
    if (!Number.isFinite(options.startMs)) throw new RangeError(`not a time: ${options.startMs}`);
    this.sites = new Map(spec.sites.map((x) => [x.id, x]));
    this.machines = new Map(spec.machines.map((m) => [m.id, m]));
    this.byIp = new Map(spec.machines.map((m) => [m.ip, m]));
    this.links = new Map((spec.links ?? []).map((l) => [linkKey(...l.between), l]));
    this.onFrame = options.onFrame;
    this.s = { version: 1, nowUs: Math.round(options.startMs * 1000), random: (options.seed ?? 1) >>> 0, order: 0, nextConnection: 1, queue: [], machines: {}, cut: [], arp: {}, last: {} };
    for (const m of spec.machines) this.s.machines[m.id] = { on: true, boot: 0, packetId: Math.floor(this.random() * 65536), bound: {}, connections: [], states: {} };
    for (const m of spec.machines) this.startApps(m);
  }

  /** Continues a saved network. Pass the same sites, machines and programs. Programs are not started again. */
  static restore(spec: NetworkSpec, saved: string, options: Pick<NetworkOptions, 'onFrame'> = {}): GroundNetwork {
    const s = fromText(saved) as Saved;
    if (s.version !== 1) throw new RangeError(`unknown version of a saved network: ${String(s.version)}`);
    const missing = spec.machines.filter((m) => !s.machines[m.id]).map((m) => m.id).concat(Object.keys(s.machines).filter((id) => !spec.machines.some((m) => m.id === id)));
    if (missing.length) throw new RangeError(`the saved network has other machines: ${missing.join(', ')}`);
    const n = new GroundNetwork({ ...spec, machines: spec.machines.map((m) => ({ ...m, apps: {} })) }, { startMs: 0, ...options });
    for (const m of spec.machines) { n.machines.set(m.id, m); n.byIp.set(m.ip, m); }
    n.s = s;
    return n;
  }

  /** Everything that changes, as text for `restore`. Not from inside a program or `onFrame`. */
  save(): string { this.checkIdle('save'); return toText(this.s); }

  get nowMs(): number { return this.s.nowUs / 1000; }

  /** Runs everything up to and including this time. Not from inside a program or `onFrame`. */
  advanceTo(ms: number): void {
    const untilUs = Math.round(ms * 1000);
    if (!Number.isFinite(untilUs)) throw new RangeError(`not a time: ${ms}`);
    if (untilUs < this.s.nowUs) throw new RangeError('time cannot go back');
    this.checkIdle('advanceTo');
    this.whileRunning(() => {
      while (this.s.queue.length && this.s.queue[0].atUs <= untilUs) {
        const q = this.s.queue.shift()!;
        this.s.nowUs = q.atUs;
        this.run(q.event);
      }
    });
    this.s.nowUs = untilUs;
  }

  /** Cuts or repairs the link between two sites. Packets already past the router still arrive. */
  setLink(a: string, b: string, up: boolean): void {
    const key = linkKey(a, b);
    if (!this.links.has(key)) throw new RangeError(`no link between ${a} and ${b}`);
    this.s.cut = this.s.cut.filter((k) => k !== key);
    if (!up) this.s.cut.push(key);
  }

  /** Changes the delay and loss of the link between two sites, both ways, or with null goes back to the description. Packets already past the router keep their time, and later ones never overtake them. */
  setLinkQuality(a: string, b: string, quality: LinkQuality | null): void {
    const key = linkKey(a, b), { [key]: _, ...others } = this.s.quality ?? {};
    if (!this.links.has(key)) throw new RangeError(`no link between ${a} and ${b}`);
    if (quality && !isLinkQuality(quality)) throw new RangeError(`bad delay or loss for the link between ${a} and ${b}`);
    this.s.quality = quality ? { ...others, [key]: { latencyMs: quality.latencyMs, jitterMs: quality.jitterMs ?? 0, loss: quality.loss ?? 0 } } : others;
  }

  /** Switches a machine off or on. It loses its connections and timers, and keeps the state of its programs. Not from inside a program or `onFrame`. */
  setPower(machine: string, on: boolean): void {
    this.checkIdle('setPower');
    const m = this.machine(machine), r = this.s.machines[machine];
    if (r.on === on) return;
    Object.assign(r, { on, boot: r.boot + 1, bound: {}, connections: [] });
    if (on) this.whileRunning(() => this.startApps(m));
  }

  isOn(machine: string): boolean { this.machine(machine); return this.s.machines[machine].on; }

  /** Lets a caller act as a program on a machine. Get it again after a power cut. */
  host(machine: string, app: string): Host {
    const m = this.machine(machine);
    if (!m.apps?.[app]) throw new RangeError(`no program ${app} on ${machine}`);
    const r = this.s.machines[machine], boot = r.boot;
    const live = (): void => { if (!r.on || r.boot !== boot) throw new Error(`${machine} was switched off`); };
    const tcp = this.tcp(m), now = (): number => this.nowMs;
    // A connection that ended is not an error: its last data can still be on the way to the program.
    const connection = (id: number): Connection | undefined => { live(); return r.connections.find((c) => c.id === id && c.app === app); };
    return {
      machine: m,
      get on() { return r.on && r.boot === boot; },
      get nowMs() { return now(); },
      state: r.states[app] ??= {},
      random: () => this.random(),
      address: (to) => this.address(to),
      bind: () => { live(); const port = this.freePort(r, (p) => p in r.bound); r.bound[port] = app; return port; },
      release: (port) => { live(); if (r.bound[port] === app) delete r.bound[port]; },
      sendTo: (to, toPort, data, fromPort) => {
        live();
        if (!m.apps?.[app]?.udp?.includes(fromPort) && r.bound[fromPort] !== app) throw new RangeError(`${app} does not own UDP port ${fromPort}`);
        if (data.length > MAX_DATAGRAM) throw new RangeError(`a datagram holds at most ${MAX_DATAGRAM} bytes, not ${data.length}`);
        this.transmit(m, { kind: 'udp', from: m.ip, to: this.address(to), fromPort, toPort, data: data.slice() });
      },
      connect: (to, port) => {
        live();
        const next = this.sequence();
        const c: Connection = {
          id: this.s.nextConnection++, app, port: this.freePort(r, (p) => r.connections.some((x) => x.port === p)), peer: { ip: this.address(to), port }, incoming: false, state: 'syn-sent',
          next, expected: 0, waiting: [], sent: [], ending: false, finSent: false, peerDone: false, told: false, retries: 0, timer: 0,
        };
        r.connections.push(c);
        openConnection(tcp, c, 'syn');
        return c.id;
      },
      write: (id, data) => { const c = connection(id); if (c && !c.ending && data.length) { c.waiting.push(data.slice()); pump(tcp, c); } },
      end: (id) => { const c = connection(id); if (c && !c.ending) { c.ending = true; pump(tcp, c); } },
      after: (ms, name, value = null) => {
        live();
        if (!Number.isFinite(ms) || ms < 0) throw new RangeError(`not a waiting time: ${ms}`);
        this.queue(this.s.nowUs + Math.round(ms * 1000), { kind: 'timer', machine, boot, app, name, value });
      },
    };
  }

  private checkIdle(method: string): void {
    if (this.running) throw new Error(`${method} cannot be called from inside a program or onFrame`);
  }

  private whileRunning(work: () => void): void {
    this.running = true;
    try { work(); } finally { this.running = false; }
  }

  private machine(id: string): Machine {
    const m = this.machines.get(id);
    if (!m) throw new RangeError(`unknown machine: ${id}`);
    return m;
  }

  private address(to: string): string { return isIp(to) ? to : this.machine(to).ip; }

  /** Mulberry32. For timing, ports and sequence numbers of a simulation, never for keys. */
  private random(): number {
    this.s.random = (this.s.random + 0x6d2b79f5) >>> 0;
    let t = this.s.random;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  }

  private sequence(): number { return Math.floor(this.random() * 2 ** 32); }

  private freePort(r: Running, taken: (port: number) => boolean): number {
    const size = 65536 - FIRST_DYNAMIC_PORT, first = Math.floor(this.random() * size);
    for (let i = 0; i < size; i++) { const port = FIRST_DYNAMIC_PORT + ((first + i) % size); if (!taken(port)) return port; }
    throw new Error(`no free port after ${r.connections.length} connections`);
  }

  private queue(atUs: number, event: Event): void {
    const q = this.s.queue, item = { atUs, order: this.s.order++, event };
    let low = 0, high = q.length;
    while (low < high) { const mid = (low + high) >> 1; if (q[mid].atUs <= atUs) low = mid + 1; else high = mid; }
    q.splice(low, 0, item);
  }

  private startApps(m: Machine): void {
    for (const [name, app] of Object.entries(m.apps ?? {})) app.start?.(this.host(m.id, name));
  }

  /** The next free moment on a path, so nothing overtakes. */
  private slot(path: string, atUs: number): number { return (this.s.last[path] = Math.max(atUs, (this.s.last[path] ?? 0) + 1)); }

  private transmit(m: Machine, p: DistributiveOmit<Packet, 'id' | 'ttl'>): void {
    const r = this.s.machines[m.id];
    r.packetId = (r.packetId + 1) % 65536;
    const packet: Packet = { ...p, id: r.packetId, ttl: 64 };
    const { router } = this.sites.get(m.site)!;
    this.onLan(m.site, m.ip, network(p.to) === network(router) ? p.to : router, packet);
  }

  /** Puts a packet on the local network, after asking for the hardware address when it is unknown. */
  private onLan(site: string, via: string, to: string, packet: Packet): void {
    const key = `${via}>${to}`, known = this.s.arp[key];
    let atUs = this.s.nowUs;
    if (!known || known.untilUs <= atUs) {
      const owner = this.byIp.get(to), router = this.sites.get(site)!.router;
      this.queue(atUs, { kind: 'arp', site, sender: via, target: to, reply: false });
      if (to !== router && !(owner && owner.site === site && this.s.machines[owner.id].on)) return; // Nobody answers.
      this.queue(atUs + LAN_US, { kind: 'arp', site, sender: to, target: via, reply: true });
      const entry = { fromUs: atUs + 2 * LAN_US, untilUs: atUs + ARP_KEPT_US };
      this.s.arp[key] = entry;
      this.s.arp[`${to}>${via}`] = { ...entry }; // The question tells the other side who asks.
      atUs += 2 * LAN_US;
    } else atUs = Math.max(atUs, known.fromUs);
    this.queue(this.slot(`lan ${via}`, atUs), { kind: 'wire', site, via, to, packet });
  }

  private route(from: string, packet: Packet): void {
    const site = this.byIp.get(packet.to)?.site;
    const link = site === undefined ? undefined : this.links.get(linkKey(from, site));
    if (site === undefined || !link || this.s.cut.includes(linkKey(from, site))) return;
    const { latencyMs, jitterMs, loss } = this.s.quality?.[linkKey(from, site)] ?? link;
    if (loss && this.random() < loss) return;
    const delayMs = latencyMs + (jitterMs ? this.random() * jitterMs : 0);
    this.queue(this.slot(`link ${from}>${site}`, this.s.nowUs + Math.round(delayMs * 1000)), { kind: 'route', site, packet: { ...packet, ttl: packet.ttl - 1 } });
  }

  private frame(site: string, data: () => Uint8Array): void {
    this.onFrame?.({ site, timeNs: BigInt(this.s.nowUs) * 1000n, data: data() });
  }

  private run(e: Event): void {
    if (e.kind === 'arp') {
      this.frame(e.site, () => (e.reply ? arpReply : arpRequest)({ senderIp: e.sender, targetIp: e.target }));
    } else if (e.kind === 'wire') {
      this.frame(e.site, () => frameOf(e.packet, e.via, e.to));
      const owner = this.byIp.get(e.to);
      this.queue(this.s.nowUs + LAN_US, owner ? { kind: 'arrive', machine: owner.id, packet: e.packet } : { kind: 'route', site: e.site, packet: e.packet });
    } else if (e.kind === 'route') {
      // At the router of the target's own site the packet goes to the machine, otherwise over the link.
      if (this.byIp.get(e.packet.to)?.site === e.site) this.onLan(e.site, this.sites.get(e.site)!.router, e.packet.to, { ...e.packet, ttl: e.packet.ttl - 1 });
      else this.route(e.site, e.packet);
    } else {
      const m = this.machine(e.machine), r = this.s.machines[e.machine];
      if (!r.on || ('boot' in e && e.boot !== r.boot)) return;
      if (e.kind === 'arrive') this.arrive(m, r, e.packet);
      else if (e.kind === 'timer') this.app(m, e.app).timer?.(this.host(m.id, e.app), e.name, e.value);
      else {
        const c = r.connections.find((x) => x.id === e.connection);
        if (c?.timer === e.timer) retry(this.tcp(m), c);
      }
    }
  }

  private app(m: Machine, name: string): App {
    const app = m.apps?.[name];
    if (!app) throw new RangeError(`no program ${name} on ${m.id}`);
    return app;
  }

  private listener(m: Machine, kind: 'udp' | 'tcp', port: number): string | undefined {
    return Object.entries(m.apps ?? {}).find(([, a]) => a[kind]?.includes(port))?.[0];
  }

  private arrive(m: Machine, r: Running, p: Packet): void {
    if (p.kind === 'udp') {
      const name = this.listener(m, 'udp', p.toPort) ?? r.bound[p.toPort];
      if (name) this.app(m, name).datagram?.(this.host(m.id, name), { from: { ip: p.from, port: p.fromPort }, port: p.toPort, data: p.data });
      return;
    }
    const tcp = this.tcp(m);
    const c = r.connections.find((x) => x.port === p.toPort && x.peer.port === p.fromPort && x.peer.ip === p.from);
    if (c) { receive(tcp, c, p); return; }
    const name = this.listener(m, 'tcp', p.toPort);
    // Flags 2 is a SYN alone.
    if (!name || p.flags !== 2) { refuse(tcp, p); return; }
    const next = this.sequence();
    const fresh: Connection = {
      id: this.s.nextConnection++, app: name, port: p.toPort, peer: { ip: p.from, port: p.fromPort }, incoming: true, state: 'syn-received',
      next, expected: (p.seq + 1) >>> 0, waiting: [], sent: [], ending: false, finSent: false, peerDone: false, told: false, retries: 0, timer: 0,
    };
    r.connections.push(fresh);
    openConnection(tcp, fresh, 'syn-ack');
  }

  private tcp(m: Machine): TcpHost {
    const r = this.s.machines[m.id];
    const tell = (c: Connection): [App, Host] => [this.app(m, c.app), this.host(m.id, c.app)];
    return {
      transmit: (c, segment) => this.transmit(m, { kind: 'tcp', from: m.ip, to: c.peer.ip, fromPort: c.port, toPort: c.peer.port, ...segment }),
      retryAfter: (c, ms) => this.queue(this.s.nowUs + ms * 1000, { kind: 'retry', machine: m.id, boot: r.boot, connection: c.id, timer: c.timer }),
      opened: (c) => { const [a, h] = tell(c); a.open?.(h, c.id, { ...c.peer }, c.incoming); },
      received: (c, data) => { const [a, h] = tell(c); a.data?.(h, c.id, data); },
      closed: (c, reason) => { const [a, h] = tell(c); a.close?.(h, c.id, reason); },
      remove: (c) => { r.connections = r.connections.filter((x) => x !== c); },
    };
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
