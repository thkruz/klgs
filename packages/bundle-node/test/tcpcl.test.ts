// A node against a program that writes raw TCPCL messages. Section numbers are from RFC 9174.
import { encodeTcpcl, TcpclDecoder } from '@klgs/bundle-protocol';
import type { ExtensionItem, TcpclMessage } from '@klgs/bundle-protocol';
import { GroundNetwork } from '@klgs/ground-network';
import type { App } from '@klgs/ground-network';
import { describe, expect, it } from 'vitest';
import { bundleNode } from '../src/index';

const contact: TcpclMessage = { kind: 'contact', canTls: false };
const init = (o: { segmentMru?: number; extensions?: ExtensionItem[] } = {}): TcpclMessage =>
  ({ kind: 'sess-init', keepaliveS: 0, segmentMru: 1000, transferMru: 1e6, nodeId: 'ipn:2.0', extensions: [], ...o });
const segment = (flags: number, size: number, extensions: ExtensionItem[] = [], transferId = 0): TcpclMessage =>
  ({ kind: 'segment', flags, transferId, extensions, data: new Uint8Array(size) });
const total = (n: number): ExtensionItem => ({ critical: true, type: 1, value: Uint8Array.of(0, 0, 0, 0, 0, 0, n >> 8, n & 255) });
const START = 2, END = 1;

function pair() {
  const node = bundleNode({ node: 1, neighbors: { 2: { machine: 'raw', over: 'tcpcl' } } });
  const decoder = new TcpclDecoder(), heard: TcpclMessage[] = [];
  let connection = 0, closed = 0;
  const raw: App = {
    tcp: [4556],
    open: (_, c) => { connection = c; },
    data: (_, __, data) => { heard.push(...decoder.push(data)); },
    close: () => { closed++; },
  };
  const net = new GroundNetwork({
    sites: [{ id: 'lab', router: '192.0.2.1' }], links: [],
    machines: [{ id: 'node', site: 'lab', ip: '192.0.2.10', apps: { app: node } }, { id: 'raw', site: 'lab', ip: '192.0.2.20', apps: { app: raw } }],
  }, { startMs: Date.UTC(2030, 0, 1) });
  const h = net.host('raw', 'app'), wait = (ms = 500): void => net.advanceTo(net.nowMs + ms);
  return {
    heard, wait,
    get closed() { return closed; },
    dial: () => { connection = h.connect('node', 4556); wait(); },
    bytes: (b: Uint8Array) => { h.write(connection, b); wait(); },
    /** Writes messages and gives the answers to them. */
    say: (...all: TcpclMessage[]) => { const from = heard.length; for (const m of all) h.write(connection, encodeTcpcl(m)); wait(); return heard.slice(from); },
    bundle: () => { node.send(net.host('node', 'app'), { destination: 'ipn:2.1', payload: new Uint8Array(3000), lifetimeMs: 1e6 }); wait(); },
    log: () => node.log(net.host('node', 'app')).map((r) => r.reason ?? r.action),
  };
}

describe('the side that accepts a session', () => {
  const ready = () => { const p = pair(); p.dial(); p.say(contact, init()); expect(p.heard.map((m) => m.kind)).toEqual(['contact', 'sess-init']); return p; };

  it('says its own version before it ends a session of another version (4.3)', () => {
    const p = pair();
    p.dial(); p.bytes(Uint8Array.of(0x64, 0x74, 0x6e, 0x21, 3, 0));
    expect(p.heard).toEqual([contact, { kind: 'sess-term', reply: false, reason: 2 }]);
    expect(p.closed).toBe(1);
  });

  it('ends the session for a critical session extension, and skips another one (4.8)', () => {
    const p = pair();
    p.dial();
    expect(p.say(contact, init({ extensions: [{ critical: true, type: 99, value: new Uint8Array(1) }] })).at(-1)).toEqual({ kind: 'sess-term', reply: false, reason: 4 });
    const q = pair();
    q.dial();
    expect(q.say(contact, init({ extensions: [{ critical: false, type: 99, value: new Uint8Array(1) }] })).at(-1)?.kind).toBe('sess-init');
    expect([p.closed, q.closed]).toEqual([1, 0]);
  });

  it('refuses a transfer with an unknown critical extension, with all its segments (5.2.4, 5.2.5)', () => {
    const p = ready(), refusal = { kind: 'refuse', reason: 5, transferId: 0 };
    expect(p.say(segment(START, 10, [{ critical: true, type: 99, value: new Uint8Array(0) }]), segment(0, 10), segment(END, 10))).toEqual([refusal, refusal, refusal]);
    expect(p.say(segment(START | END, 10, [{ critical: false, type: 99, value: new Uint8Array(0) }], 1))).toMatchObject([{ kind: 'ack', transferId: 1, length: 10 }]);
  });

  it.each([['longer', 15], ['shorter', 25]])('refuses a transfer that is %s than announced (5.2.5.1)', (_, announced) => {
    const p = ready();
    expect(p.say(segment(START, 10, [total(announced)]), segment(END, 10))).toMatchObject([{ kind: 'ack', length: 10 }, { kind: 'refuse', reason: 4 }]);
    expect(p.log()).toEqual([]);
  });

  it('refuses a new transfer after it said the session ends (6.1)', () => {
    const p = ready();
    p.wait(61_000);
    expect(p.heard.at(-1)).toEqual({ kind: 'sess-term', reply: false, reason: 1 });
    expect(p.say(segment(START | END, 10))).toEqual([{ kind: 'refuse', reason: 6, transferId: 0 }]);
  });

  it('rejects an answer to a transfer that does not exist (5.1.2)', () => {
    expect(ready().say({ kind: 'ack', flags: 1, transferId: 7, length: 1 }, { kind: 'refuse', reason: 0, transferId: 7 }))
      .toEqual([{ kind: 'reject', reason: 3, rejectedType: 2 }, { kind: 'reject', reason: 3, rejectedType: 3 }]);
  });
});

describe('the side that opens a session', () => {
  it('speaks first, and keeps its segments within the limit of the other side', () => {
    const p = pair();
    p.bundle();
    expect(p.heard).toEqual([contact]);
    p.say(contact, init({ segmentMru: 700 }));
    const segments = p.heard.flatMap((m) => (m.kind === 'segment' ? [m] : []));
    expect(segments.length).toBeGreaterThan(4);
    expect(Math.max(...segments.map((m) => m.data.length))).toBe(700);
    expect([segments[0].flags, segments.at(-1)!.flags]).toEqual([START, END]);
  });

  it('only closes when the answer has another version (4.3)', () => {
    const p = pair();
    p.bundle(); p.bytes(Uint8Array.of(0x64, 0x74, 0x6e, 0x21, 3, 0));
    expect(p.heard).toEqual([contact]);
    expect(p.closed).toBe(1);
  });

  it('ends the session when the other side accepts no usable segment (4.7)', () => {
    const p = pair();
    p.bundle();
    expect(p.say(contact, init({ segmentMru: 0 })).at(-1)).toEqual({ kind: 'sess-term', reply: false, reason: 4 });
    expect(p.log().at(-1)).toContain('too small');
  });
});
