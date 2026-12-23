import { Receiver, Sender, MemoryStore, bytesSource, decodePdu } from '../src';
import type { SendRequest, Settings, TransactionEvent } from '../src';

export const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
export const bytes = (h: string): Uint8Array => new Uint8Array(Buffer.from(h.replace(/\s/g, ''), 'hex'));
/** A file whose octets depend on their place. */
export const file = (n: number, seed = 0): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i * 31 + (i >> 8) + seed) & 0xff);

/** mulberry32: the same numbers for the same seed. */
export function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Sent { t: number; from: 'sender' | 'receiver'; lost: boolean; bytes: Uint8Array; type: string; received?: Uint8Array }

export interface PairOptions {
  data?: Uint8Array;
  request?: Partial<SendRequest>;
  settings?: Partial<Settings>;
  maxFileSize?: number;
  /** True to lose a PDU. `n` counts PDUs of that type from that side, from 0. */
  lose?(type: string, from: 'sender' | 'receiver', n: number): boolean;
  /** Octets the far end gets in place of the ones sent. */
  tamper?(type: string, n: number, octets: Uint8Array): Uint8Array | undefined;
  /** Runs at the start of each step. */
  act?(ms: number, sender: Sender, receiver: Receiver | undefined): void;
}

/** A sender and a receiver joined by a link with no delay, one PDU each way every 100 ms. */
export function pair(o: PairOptions = {}) {
  const data = o.data ?? file(100);
  const store = new MemoryStore();
  const settings = { segmentSize: 16, ...o.settings };
  const sender = new Sender({ sourceId: 0xa1n, destinationId: 1n, entityIdLength: 2, sequenceNumber: 7n, sequenceLength: 4, file: bytesSource(data), sourceName: 'a', destinationName: 'b', settings, ...o.request });
  let receiver: Receiver | undefined;
  const log: Sent[] = [];
  const events = { sender: [] as TransactionEvent[], receiver: [] as TransactionEvent[] };
  const counts = new Map<string, number>();
  let now = 0;

  const collect = () => {
    events.sender.push(...sender.takeEvents());
    events.receiver.push(...(receiver?.takeEvents() ?? []));
  };
  const carry = (from: 'sender' | 'receiver', octets: Uint8Array) => {
    const pdu = decodePdu(octets);
    const key = `${from} ${pdu.type}`;
    const n = counts.get(key) ?? 0;
    counts.set(key, n + 1);
    const lost = o.lose?.(pdu.type, from, n) ?? false;
    const changed = o.tamper?.(pdu.type, n, octets);
    log.push({ t: now, from, lost, bytes: octets, type: pdu.type, ...(changed ? { received: changed } : {}) });
    if (lost) return;
    if (changed) octets = changed;
    if (from === 'receiver') return sender.receive(octets, now);
    receiver ??= new Receiver(pdu, { store, maxFileSize: o.maxFileSize ?? 1 << 20, settings });
    receiver.receive(octets, now);
  };
  const step = () => {
    now += 100;
    o.act?.(now, sender, receiver);
    sender.tick(now);
    receiver?.tick(now);
    const down = sender.nextPdu(now);
    if (down) carry('sender', down);
    const up = receiver?.nextPdu(now);
    if (up) carry('receiver', up);
    collect();
  };
  const run = (ms = 120_000) => {
    const end = now + ms;
    while (now < end && !(sender.done && !sender.hasOutput && (!receiver || (receiver.done && !receiver.hasOutput)))) step();
    collect();
  };
  return { sender, store, data, log, events, step, run, get receiver() { return receiver!; }, get now() { return now; } };
}
