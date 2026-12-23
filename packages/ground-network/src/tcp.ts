import { TCP_FLAG } from '@klgs/packet-capture';
import { MSS } from './packet';
import type { TcpPacket } from './packet';
import type { Address, CloseReason } from './types';

const { ACK, FIN, PSH, RST, SYN } = TCP_FLAG;
const WINDOW = 64240;
const FIRST_RETRY_MS = 1000;
const MAX_RETRIES = 5;
/** How long a side that closed waits for the other side to close. */
const CLOSE_WAIT_MS = 60_000;

const add = (seq: number, n: number): number => (seq + n) >>> 0;
/** Signed distance from b to a, across the wrap at 2^32. */
const ahead = (a: number, b: number): number => (a - b) | 0;

interface Sent { seq: number; flags: number; data: Uint8Array }

/** One end of a TCP connection. Plain data, so it can be saved. */
export interface Connection {
  id: number;
  app: string;
  port: number;
  peer: Address;
  incoming: boolean;
  state: 'syn-sent' | 'syn-received' | 'open';
  /** Next sequence number to send, and the next one expected from the peer. */
  next: number;
  expected: number;
  waiting: Uint8Array[];
  sent: Sent[];
  /** The program asked to close, and the FIN went out. */
  ending: boolean;
  finSent: boolean;
  peerDone: boolean;
  /** The program knows that the connection ended. */
  told: boolean;
  retries: number;
  /** Changes when the retry timer is set again, so an old timer has no effect. */
  timer: number;
}

/** What a connection needs from the machine it runs on. */
export interface TcpHost {
  transmit(c: Pick<Connection, 'port' | 'peer'>, segment: Pick<TcpPacket, 'seq' | 'ack' | 'flags' | 'data'>): void;
  retryAfter(c: Connection, ms: number): void;
  opened(c: Connection): void;
  received(c: Connection, data: Uint8Array): void;
  closed(c: Connection, reason: CloseReason): void;
  remove(c: Connection): void;
}

const NOTHING = new Uint8Array(0);
const length = (s: { flags: number; data: Uint8Array }): number => s.data.length + (s.flags & SYN ? 1 : 0) + (s.flags & FIN ? 1 : 0);

function push(h: TcpHost, c: Connection, flags: number, data: Uint8Array): void {
  const s = { seq: c.next, flags, data };
  c.sent.push(s);
  c.next = add(c.next, length(s));
  h.transmit(c, { ...s, ack: flags & ACK ? c.expected : 0 });
}

function setTimer(h: TcpHost, c: Connection): void {
  c.timer++;
  if (c.sent.length) h.retryAfter(c, FIRST_RETRY_MS * 2 ** c.retries);
  else if (c.finSent && !c.peerDone) h.retryAfter(c, CLOSE_WAIT_MS);
}

const acknowledge = (h: TcpHost, c: Connection): void => h.transmit(c, { seq: c.next, ack: c.expected, flags: ACK, data: NOTHING });

/** Sends waiting bytes up to the window, then the FIN. */
export function pump(h: TcpHost, c: Connection): void {
  if (c.state !== 'open') return;
  const idle = c.sent.length === 0;
  let inFlight = c.sent.reduce((n, s) => n + s.data.length, 0);
  while (c.waiting.length && inFlight + Math.min(MSS, c.waiting[0].length) <= WINDOW) {
    const head = c.waiting[0], data = head.slice(0, MSS);
    if (head.length > MSS) c.waiting[0] = head.slice(MSS); else c.waiting.shift();
    push(h, c, c.waiting.length ? ACK : ACK | PSH, data);
    inFlight += data.length;
  }
  if (c.ending && !c.finSent && !c.waiting.length) { c.finSent = true; push(h, c, ACK | FIN, NOTHING); }
  if (idle) setTimer(h, c);
}

export function openConnection(h: TcpHost, c: Connection, flags: 'syn' | 'syn-ack'): void {
  push(h, c, flags === 'syn' ? SYN : SYN | ACK, NOTHING);
  setTimer(h, c);
}

function finish(h: TcpHost, c: Connection, reason: CloseReason): void {
  h.remove(c);
  // A program never hears of a connection that did not open for it.
  if (!c.told && c.state !== 'syn-received') { c.told = true; h.closed(c, reason); }
}

/** The timer ran out: sends everything without an answer again, or gives up. */
export function retry(h: TcpHost, c: Connection): void {
  if (!c.sent.length || c.retries >= MAX_RETRIES) { finish(h, c, 'timeout'); return; }
  c.retries++;
  for (const s of c.sent) h.transmit(c, { ...s, ack: s.flags & ACK ? c.expected : 0 });
  setTimer(h, c);
}

/** The answer to a segment that belongs to no connection. */
export function refuse(h: TcpHost, p: TcpPacket): void {
  if (p.flags & RST) return;
  const to = { port: p.toPort, peer: { ip: p.from, port: p.fromPort } };
  if (p.flags & ACK) h.transmit(to, { seq: p.ack, ack: 0, flags: RST, data: NOTHING });
  else h.transmit(to, { seq: 0, ack: add(p.seq, length(p)), flags: RST | ACK, data: NOTHING });
}

export function receive(h: TcpHost, c: Connection, p: TcpPacket): void {
  if (p.flags & RST) {
    // A reset with other numbers is old or forged.
    if (c.state === 'syn-sent') { if (p.flags & ACK && p.ack === c.next) finish(h, c, 'refused'); }
    else if (p.seq === c.expected) finish(h, c, 'reset');
    return;
  }
  if (c.state === 'syn-sent') {
    if ((p.flags & (SYN | ACK)) !== (SYN | ACK) || p.ack !== c.next) return;
    c.expected = add(p.seq, 1); c.sent = []; c.retries = 0; c.state = 'open';
    setTimer(h, c); acknowledge(h, c); h.opened(c); pump(h, c);
    return;
  }
  // The peer did not get our answer to its SYN: our retry timer sends it again.
  if (p.flags & SYN) { if (c.state === 'open') acknowledge(h, c); return; }
  if (p.flags & ACK && ahead(p.ack, c.next) <= 0) {
    const before = c.sent.length;
    c.sent = c.sent.filter((s) => ahead(add(s.seq, length(s)), p.ack) > 0);
    if (c.sent.length < before) { c.retries = 0; setTimer(h, c); }
    if (c.state === 'syn-received' && !c.sent.length) { c.state = 'open'; h.opened(c); }
  }
  if (length(p) > 0) {
    const inOrder = p.seq === c.expected;
    if (inOrder) c.expected = add(c.expected, length(p));
    acknowledge(h, c);
    if (inOrder && p.data.length) h.received(c, p.data);
    if (inOrder && p.flags & FIN) {
      c.peerDone = true; c.ending = true;
      if (!c.told) { c.told = true; h.closed(c, 'finished'); }
    }
  }
  pump(h, c);
  if (c.peerDone && c.finSent && !c.sent.length) h.remove(c);
}
