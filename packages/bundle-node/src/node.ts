import {
  addBib, BlockType, bundleAgeBlock, BundleFlag, decodeBundle, encodeBundle, expired, fromDtnTime, hopCountBlock, LTP_UDP_PORT, payloadBlock, payloadOf,
  previousNodeBlock, readBundleAge, readHopCount, TCPCL_PORT, toDtnTime, WireError,
} from '@klgs/bundle-protocol';
import type { Block, Bundle } from '@klgs/bundle-protocol';
import type { Host } from '@klgs/ground-network';
import { integrityOf, nodeOf } from './integrity';
import { LtpCarrier, MAX_LTP_TIMEOUT_MS } from './ltp-carrier';
import { later, MAX_BUNDLE, stateOf } from './state';
import type { Carrier, NodeState, Stored } from './state';
import { TcpclCarrier } from './tcpcl-carrier';
import type { BundleNode, BundleRecord, Neighbor, NodeOptions } from './types';

/** Most bundles that a node remembers to find copies. The oldest go first. */
const MAX_SEEN = 10_000;
/** Longest endpoint id. Each one is copied to the log. */
const MAX_EID = 1024;

type Info = NonNullable<BundleRecord['bundle']>;
const keyOf = (i: Info): string => `${i.source} ${i.createdMs} ${i.sequence}`;

function infoOf(b: Bundle, integrity: string): Info {
  const { source, destination, created, lifetime } = b.primary;
  return { source, destination, createdMs: created.time === 0 ? 0 : fromDtnTime(created.time), sequence: String(created.sequence), lifetimeMs: String(lifetime), integrity };
}

function checkOptions(o: NodeOptions): void {
  if (!Number.isSafeInteger(o.node) || o.node < 1) throw new RangeError(`not a node number: ${o.node}`);
  if (o.neighbors?.[o.node]) throw new RangeError('a node cannot be its own neighbor');
  const timeout = o.ltpTimeoutMs ?? 3000;
  if (!(timeout > 0 && timeout < MAX_LTP_TIMEOUT_MS)) throw new RangeError(`ltpTimeoutMs must be above 0 and below ${MAX_LTP_TIMEOUT_MS}`);
  for (const [to, via] of Object.entries(o.routes ?? {})) if (!o.neighbors?.[via]) throw new RangeError(`the route to node ${to} goes through ${via}, which is not a neighbor`);
}

/** A bundle node that stores and forwards. Run it as one program on a machine of a `GroundNetwork`. */
export function bundleNode(o: NodeOptions): BundleNode {
  checkOptions(o);
  const retryMs = o.retryMs ?? 10_000, logLimit = o.logLimit ?? 5000, storeBytes = o.storeBytes ?? 64 * MAX_BUNDLE, self = `ipn:${o.node}.0`;
  const neighbor = (n: number): Neighbor | undefined => (o.neighbors && Object.hasOwn(o.neighbors, n) ? o.neighbors[n] : undefined);

  const record = (h: Host, r: Omit<BundleRecord, 'atMs'>): void => {
    const { log } = stateOf(h), entry = { atMs: h.nowMs, ...r };
    log.push(entry);
    if (log.length > logLimit) log.splice(0, log.length - logLimit);
    o.onRecord?.(h, entry);
  };

  const carrier: Carrier = {
    received: (h, bytes, over, peer) => {
      const base = { bytes: bytes.length, over, peer };
      let b: Bundle;
      try {
        b = decodeBundle(bytes);
        // With an encryption block, `decodeBundle` does not look into these. This node must read them.
        for (const x of b.blocks) { if (x.type === BlockType.hopCount) readHopCount(x); if (x.type === BlockType.bundleAge) readBundleAge(x); }
      } catch (e) {
        if (!(e instanceof WireError || e instanceof RangeError)) throw e;
        record(h, { ...base, action: 'dropped', reason: `not a valid bundle: ${e.message.slice(0, 200)}` });
        return;
      }
      if (Math.max(b.primary.source.length, b.primary.destination.length) > MAX_EID) { record(h, { ...base, action: 'dropped', reason: 'endpoint id too long' }); return; }
      const s = stateOf(h), integrity = s.check === 'off' ? 'not checked' : integrityOf(b, o.keys ?? {}), info = infoOf(b, integrity), key = keyOf(info);
      const drop = (reason: string): void => record(h, { ...base, action: 'dropped', reason, bundle: info });
      if (expired(b, h.nowMs)) { drop('expired'); return; }
      if (b.primary.fragment) { drop('fragment'); return; }
      if (s.check === 'require' && integrity !== 'valid') { drop('integrity'); return; }
      for (const [k, until] of Object.entries(s.seen)) if (until < h.nowMs) delete s.seen[k];
      if (!s.takeCopies && Object.hasOwn(s.seen, key)) { drop('duplicate'); return; }
      const known = Object.keys(s.seen);
      for (const k of known.slice(0, Math.max(0, known.length + 1 - MAX_SEEN))) delete s.seen[k];
      s.seen[key] = expiryOf(h, b);
      record(h, { ...base, action: 'received', bundle: info });
      accept(h, b, bytes, info);
    },
    done: (h, next, key) => {
      const s = stateOf(h), item = s.store.find((x) => x.key === key && x.next === next);
      delete s.active[next];
      if (item) {
        s.store = s.store.filter((x) => x !== item);
        record(h, { action: 'forwarded', bytes: item.bytes.length, bundle: item.info, ...way(h, next) });
      }
      pump(h, next);
    },
    failed: (h, next, key, reason) => {
      const s = stateOf(h), item = s.store.find((x) => x.key === key && x.next === next);
      delete s.active[next];
      if (item) {
        item.retryAtMs = h.nowMs + retryMs;
        record(h, { action: 'retry', reason, bytes: item.bytes.length, bundle: item.info, ...way(h, next) });
      }
      pump(h, next);
    },
  };
  const tcpcl = new TcpclCarrier(o.node, o.idleMs ?? 30_000, carrier, o.tls);
  const ltp = new LtpCarrier(o.node, o.ltpTimeoutMs ?? 3000, (next) => neighbor(next)!.machine, carrier);

  function way(h: Host, next: number): Pick<BundleRecord, 'peer' | 'over'> { const n = neighbor(next)!; return { peer: h.address(n.machine), over: n.over }; }

  function expiryOf(h: Host, b: Bundle): number {
    const { created, lifetime } = b.primary;
    if (created.time !== 0) return fromDtnTime(created.time) + Number(lifetime);
    return h.nowMs + Number(lifetime) - readBundleAge(b.blocks.find((x) => x.type === BlockType.bundleAge)!);
  }

  /** Delivers a good bundle here, or stores it for the next node. */
  function accept(h: Host, b: Bundle, bytes: Uint8Array, info: Info): void {
    const node = nodeOf(info.destination), drop = (reason: string): void => record(h, { action: 'dropped', reason, bytes: bytes.length, bundle: info });
    if (node === o.node) {
      const number = Number(info.destination.split('.')[1]), service = o.services && Object.hasOwn(o.services, number) ? o.services[number] : undefined;
      if (!service) { drop('no such service'); return; }
      record(h, { action: 'delivered', bytes: bytes.length, bundle: info });
      service(h, { source: info.source, destination: info.destination, createdMs: info.createdMs, sequence: info.sequence, integrity: info.integrity, payload: payloadOf(b) });
      return;
    }
    const next = node === undefined ? undefined : neighbor(node) ? node : o.routes?.[node];
    if (next === undefined) { drop('no route'); return; }
    const hops = b.blocks.find((x) => x.type === BlockType.hopCount);
    if (hops) { const { limit, count } = readHopCount(hops); if (count >= limit) { drop('too many hops'); return; } }
    removeExpired(h);
    if (stateOf(h).store.reduce((n, x) => n + x.bytes.length, bytes.length) > storeBytes) {
      // It was not kept, so it can come again.
      delete stateOf(h).seen[keyOf(info)];
      drop('storage full');
      return;
    }
    const expiresMs = expiryOf(h, b);
    stateOf(h).store.push({ key: keyOf(info), next, bytes, receivedMs: h.nowMs, expiresMs, retryAtMs: 0, info });
    later(h, expiresMs - h.nowMs + 1, 'expire', 0);
    pump(h, next);
  }

  /** The bundle as it leaves: one more hop, this node as the previous one, and its age. */
  function outgoing(h: Host, item: Stored): Uint8Array {
    const b = decodeBundle(item.bytes), rest = b.blocks.filter((x) => x.type !== BlockType.previousNode);
    const changed = rest.map((x): Block => {
      const options = { flags: x.flags, crcType: x.crcType };
      if (x.type === BlockType.hopCount) { const { limit, count } = readHopCount(x); return hopCountBlock(x.number, { limit, count: count + 1 }, options); }
      if (x.type === BlockType.bundleAge) return bundleAgeBlock(x.number, readBundleAge(x) + Math.round(h.nowMs - item.receivedMs), options);
      return x;
    });
    let number = 2;
    while (changed.some((x) => x.number === number)) number++;
    return encodeBundle({ primary: b.primary, blocks: [previousNodeBlock(number, self), ...changed] });
  }

  function removeExpired(h: Host): void {
    const s = stateOf(h), old = s.store.filter((x) => x.expiresMs < h.nowMs && s.active[x.next] !== x.key);
    s.store = s.store.filter((x) => !old.includes(x));
    for (const x of old) record(h, { action: 'dropped', reason: 'expired', bytes: x.bytes.length, bundle: x.info });
  }

  /** Sends the first bundle for a neighbor, or sets a timer for the time when it can go. */
  function pump(h: Host, next: number): void {
    const s = stateOf(h);
    if (s.active[next] !== undefined) return;
    removeExpired(h);
    const item = s.store.find((x) => x.next === next), n = neighbor(next);
    if (!item || !n) return;
    let at = Math.max(item.retryAtMs, h.nowMs);
    if (n.planned) at = Math.min(...s.contacts.filter((c) => c.node === next && c.endMs > at).map((c) => Math.max(c.startMs, at)));
    if (at === Infinity) return;
    if (at > h.nowMs) {
      const planned = s.wake[next];
      if (planned !== undefined && planned > h.nowMs && planned <= at) return;
      s.wake[next] = at;
      later(h, at - h.nowMs, 'pump', next);
      return;
    }
    const bytes = outgoing(h, item);
    if (bytes.length > MAX_BUNDLE) {
      s.store = s.store.filter((x) => x !== item);
      record(h, { action: 'dropped', reason: 'too large to send on', bytes: bytes.length, bundle: item.info });
      pump(h, next);
      return;
    }
    s.active[next] = item.key;
    if (n.over === 'tcpcl') tcpcl.send(h, next, n.machine, item.key, bytes); else ltp.send(h, next, item.key, bytes);
  }

  const pumpAll = (h: Host): void => { for (const next of new Set(stateOf(h).store.map((x) => x.next))) pump(h, next); };

  return {
    udp: [LTP_UDP_PORT],
    tcp: [TCPCL_PORT],
    start: (h) => {
      const fresh: NodeState = {
        sequence: 0, store: [], seen: {}, log: [], contacts: [], check: o.check ?? (Object.keys(o.keys ?? {}).length ? 'require' : 'off'),
        active: {}, wake: {}, tcpcl: {}, ltpNumber: 1 + Math.floor(h.random() * 2 ** 31), ltpSend: {}, ltpReceive: {},
      };
      // After a power cut the stored bundles, the log and the plan are still there. Outgoing transfers start again.
      // LTP receivers stay, because their reports told the sender what it does not need to send again.
      const { sequence, store, seen, log, contacts, check, tlsMode, takeCopies, ltpReceive } = { ...fresh, ...(h.state as Partial<NodeState>) };
      Object.assign(h.state, fresh, { sequence, store, seen, log, contacts, check, ltpReceive }, tlsMode && { tlsMode }, takeCopies && { takeCopies });
      ltp.start(h);
      for (const x of store) later(h, x.expiresMs - h.nowMs + 1, 'expire', 0);
      pumpAll(h);
    },
    datagram: (h, d) => ltp.datagram(h, d.from, d.data),
    open: (h, c, peer, incoming) => tcpcl.open(h, c, peer.ip, incoming),
    data: (h, c, data) => tcpcl.data(h, c, data),
    close: (h, c, reason) => tcpcl.close(h, c, reason),
    timer: (h, name, value) => {
      if (name === 'pump') pump(h, value as number);
      else if (name === 'tcpcl') tcpcl.timer(h, value as number);
      else if (name === 'ltp-send') ltp.sendTimer(h, value as string);
      else if (name === 'ltp-receive') ltp.receiveTimer(h, value as string);
      else if (name === 'expire') { removeExpired(h); pumpAll(h); }
    },

    send: (h, m) => {
      if (m.payload.length > MAX_BUNDLE - 1024) throw new RangeError(`the payload is too large: ${m.payload.length} bytes`);
      const s = stateOf(h), sequence = m.sequence ?? s.sequence + 1, source = `ipn:${o.node}.${m.service ?? 1}`;
      let b: Bundle = {
        primary: {
          flags: BundleFlag.mustNotFragment, crcType: 1, destination: m.destination, source, reportTo: self,
          created: { time: toDtnTime(Math.floor(m.createdMs ?? h.nowMs)), sequence }, lifetime: m.lifetimeMs,
        },
        blocks: [hopCountBlock(2, { limit: m.hopLimit ?? 16, count: 0 }, { crcType: 1 }), payloadBlock(m.payload.slice(), { crcType: 2 })],
      };
      if (o.sign) b = addBib(b, { targets: [0, 1], source: self, ...o.sign });
      const bytes = encodeBundle(b), info = infoOf(b, o.sign ? 'valid' : 'none');
      s.sequence = Math.max(s.sequence, sequence);
      record(h, { action: 'created', bytes: bytes.length, bundle: info });
      accept(h, b, bytes, info);
    },
    setContacts: (h, contacts) => {
      for (const c of contacts) {
        if (!(Number.isFinite(c.startMs) && Number.isFinite(c.endMs) && c.startMs < c.endMs)) throw new RangeError('a contact must end after it starts');
        if (!neighbor(c.node)?.planned) throw new RangeError(`node ${c.node} is not a planned neighbor`);
      }
      stateOf(h).contacts = contacts.map((c) => ({ ...c }));
      pumpAll(h);
    },
    setCheck: (h, check) => { stateOf(h).check = check; },
    setTls: (h, mode) => {
      if (!o.tls) throw new RangeError(`node ${o.node} has no certificate`);
      stateOf(h).tlsMode = mode;
      // A machine that is off has no sessions to end. It forgets the old ones when it starts.
      if (h.on) tcpcl.endAll(h, 'the TLS rule changed');
    },
    setDropCopies: (h, drop) => { stateOf(h).takeCopies = !drop; },
    log: (h) => stateOf(h).log,
    stored: (h) => stateOf(h).store.length,
  };
}
