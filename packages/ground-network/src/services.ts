import { dnsQuery, dnsResponse, ntpRequest, ntpResponse } from '@klgs/packet-capture';
import type { App, Host, Json } from './types';

const NTP_PORT = 123;
const DNS_PORT = 53;
const nowNs = (h: Host): bigint => BigInt(Math.round(h.nowMs * 1000)) * 1000n;
const text = (b: Uint8Array): string => new TextDecoder().decode(b);
const count = (h: Host, key: string): void => { h.state[key] = Number(h.state[key] ?? 0) + 1; };

/** Calls `work` again and again. The first time is a random moment in the first period, so machines do not act together. */
function every(periodMs: number, work: (h: Host) => void): Pick<App, 'start' | 'timer'> {
  if (!(periodMs > 0)) throw new RangeError(`not a period: ${periodMs}`);
  return {
    start: (h) => h.after(h.random() * periodMs, 'work'),
    timer: (h) => { h.after(periodMs, 'work'); work(h); },
  };
}

/** Answers time requests. `referenceIp` is the address of its own time source. */
export function timeServer(o: { referenceIp: string }): App {
  return {
    udp: [NTP_PORT],
    datagram: (h, d) => {
      if (d.data.length < 48) return;
      count(h, 'answered');
      h.sendTo(d.from.ip, d.from.port, ntpResponse({ request: d.data, receiveNs: nowNs(h), transmitNs: nowNs(h), referenceIp: o.referenceIp }), NTP_PORT);
    },
  };
}

/** Asks a time server. Counts `asked` and `answered` in its state. It does not change a clock. */
export function timeClient(o: { server: string; everyMs: number }): App {
  return {
    udp: [NTP_PORT],
    ...every(o.everyMs, (h) => { count(h, 'asked'); h.sendTo(o.server, NTP_PORT, ntpRequest(nowNs(h)), NTP_PORT); }),
    datagram: (h, d) => { if (d.from.ip === h.address(o.server) && d.data.length >= 48) count(h, 'answered'); },
  };
}

/** The id and name of a DNS question, or undefined for anything else. */
function question(b: Uint8Array): { id: number; name: string } | undefined {
  // One question, and not an answer.
  if (b.length < 17 || b[2] & 0x80 || b[4] !== 0 || b[5] !== 1) return undefined;
  const labels: string[] = [];
  let at = 12;
  while (b[at]) {
    if (b[at] > 63 || at + 1 + b[at] >= b.length) return undefined;
    labels.push(text(b.subarray(at + 1, at + 1 + b[at])));
    at += 1 + b[at];
  }
  // Type A, class IN.
  if (b[at + 1] !== 0 || b[at + 2] !== 1 || b[at + 3] !== 0 || b[at + 4] !== 1) return undefined;
  return { id: b[0] * 256 + b[1], name: labels.join('.') };
}

/** Answers questions for the names in the table. Does not answer for other names. */
export function nameServer(o: { addresses: Record<string, string> }): App {
  const table = new Map(Object.entries(o.addresses).map(([name, ip]) => [name.toLowerCase(), ip]));
  return {
    udp: [DNS_PORT],
    datagram: (h, d) => {
      const q = question(d.data), address = q && table.get(q.name.toLowerCase());
      if (!q || !address) { count(h, 'ignored'); return; }
      count(h, 'answered');
      h.sendTo(d.from.ip, d.from.port, dnsResponse({ ...q, address }), DNS_PORT);
    },
  };
}

/** Asks for the names in turn. */
export function nameClient(o: { server: string; names: string[]; everyMs: number }): App {
  if (!o.names.length) throw new RangeError('no names to ask for');
  return {
    ...every(o.everyMs, (h) => {
      const asked = Number(h.state.asked ?? 0);
      h.state.asked = asked + 1;
      const id = Math.floor(h.random() * 65536);
      h.state.id = id;
      // A new port for each question, as real resolvers do.
      if (typeof h.state.port === 'number') h.release(h.state.port);
      const port = h.bind();
      h.state.port = port;
      h.sendTo(o.server, DNS_PORT, dnsQuery({ id, name: o.names[asked % o.names.length] }), port);
    }),
    datagram: (h, d) => { if (d.data.length > 12 && d.data[0] * 256 + d.data[1] === h.state.id) count(h, 'answered'); },
  };
}

/** Accepts lines of JSON, answers each one, and keeps the latest per machine in `state.latest`. */
export function statusCollector(o: { port: number }): App {
  const MAX_LINE = 4096;
  /** The start of a line per connection, one character per byte, so a split UTF-8 character stays whole. */
  const partial = (h: Host): Record<string, string> => (h.state.partial ??= {}) as Record<string, string>;
  const accept = (h: Host, line: string): string => {
    let status: Json;
    try { status = JSON.parse(text(Uint8Array.from(line, (c) => c.charCodeAt(0)))) as Json; } catch { return 'error\n'; }
    if (typeof status === 'object' && status && !Array.isArray(status) && typeof status.machine === 'string') {
      // A list, because a machine name from the network must not become an object key.
      const { machine } = status, others = ((h.state.latest ?? []) as { machine: string }[]).filter((x) => x.machine !== machine);
      h.state.latest = [...others, { machine, atMs: h.nowMs, status }].slice(-100);
    }
    return 'ok\n';
  };
  return {
    tcp: [o.port],
    start: (h) => { h.state.partial = {}; },
    data: (h, c, data) => {
      const lines = ((partial(h)[c] ?? '') + Array.from(data, (b) => String.fromCharCode(b)).join('')).split('\n');
      const rest = lines.pop()!;
      for (const line of lines) h.write(c, new TextEncoder().encode(accept(h, line)));
      if (rest.length > MAX_LINE) h.end(c);
      if (rest && rest.length <= MAX_LINE) partial(h)[c] = rest; else delete partial(h)[c];
    },
    close: (h, c) => { delete partial(h)[c]; },
  };
}

/**
 * Reports to a collector: connects, sends one line, waits for the answer and closes.
 * A report without an answer after `answerMs` (default 30 s) counts once in `state.failed`.
 */
export function statusReporter(o: { collector: string; port: number; everyMs: number; answerMs?: number }): App {
  /** Takes a connection off the list of reports without an answer. False if it was not on it. */
  const settle = (h: Host, c: number): boolean => {
    const waiting = (h.state.waiting ?? []) as number[];
    h.state.waiting = waiting.filter((x) => x !== c);
    return waiting.includes(c);
  };
  const fail = (h: Host, reason: string): void => { count(h, 'failed'); h.state.lastFailure = reason; };
  const routine = every(o.everyMs, (h) => {
    const c = h.connect(o.collector, o.port);
    h.state.waiting = [...(h.state.waiting as number[]), c];
    h.after(o.answerMs ?? 30_000, 'give up', c);
  });
  return {
    start: (h) => { h.state.waiting = []; routine.start?.(h); },
    timer: (h, name, value) => {
      if (name === 'work') routine.timer?.(h, name, value);
      else if (settle(h, value as number)) { fail(h, 'no answer'); h.end(value as number); }
    },
    open: (h, c) => {
      if (!(h.state.waiting as number[]).includes(c)) return;
      count(h, 'sent');
      h.write(c, new TextEncoder().encode(`${JSON.stringify({ machine: h.machine.id, status: 'ok', sequence: h.state.sent })}\n`));
    },
    data: (h, c) => { if (settle(h, c)) { count(h, 'answered'); h.end(c); } },
    close: (h, c, reason) => { if (settle(h, c)) fail(h, reason); },
  };
}
