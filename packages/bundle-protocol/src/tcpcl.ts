// TCP convergence layer version 4 messages, RFC 9174. This file has the byte formats only: no sockets and no session state.
import { WireError, concat, plain, readUint, uintBytes, utf8 } from './bytes';
import type { Uint } from './bytes';

export const TCPCL_PORT = 4556;
const MAGIC = Uint8Array.of(0x64, 0x74, 0x6e, 0x21);
const VERSION = 4;

export const MessageType = { segment: 1, ack: 2, refuse: 3, keepalive: 4, sessTerm: 5, reject: 6, sessInit: 7 } as const;
/** Flags of a segment, and of the acknowledgment that repeats them (section 5.2.2). */
export const SegmentFlag = { end: 1, start: 2 } as const;
export const TermReason = { unknown: 0, idleTimeout: 1, versionMismatch: 2, busy: 3, contactFailure: 4, resourceExhaustion: 5 } as const;
export const RefuseReason = { unknown: 0, completed: 1, noResources: 2, retransmit: 3, notAcceptable: 4, extensionFailure: 5, sessionTerminating: 6 } as const;
export const RejectReason = { typeUnknown: 1, unsupported: 2, unexpected: 3 } as const;
/** Transfer extension item type for the total length, an 8-byte unsigned integer (section 5.2.5.1). */
export const TRANSFER_LENGTH_EXTENSION = 1;

export interface ExtensionItem { critical: boolean; type: number; value: Uint8Array }

export type TcpclMessage =
  | { kind: 'contact'; canTls: boolean }
  | { kind: 'sess-init'; keepaliveS: number; segmentMru: Uint; transferMru: Uint; /** Empty when the peer does not say. */ nodeId: string; extensions: ExtensionItem[] }
  | { kind: 'sess-term'; reply: boolean; reason: number }
  | { kind: 'segment'; flags: number; transferId: Uint; /** Only allowed with the start flag. */ extensions: ExtensionItem[]; data: Uint8Array }
  | { kind: 'ack'; flags: number; transferId: Uint; /** Total bytes of the transfer received so far. */ length: Uint }
  | { kind: 'refuse'; reason: number; transferId: Uint }
  | { kind: 'keepalive' }
  | { kind: 'reject'; reason: number; /** Type byte of the message that was rejected. */ rejectedType: number };

const u8 = (v: Uint, what: string) => uintBytes(v, 1, what);
const u16 = (v: Uint, what: string) => uintBytes(v, 2, what);
const u32 = (v: Uint, what: string) => uintBytes(v, 4, what);
const u64 = (v: Uint, what: string) => uintBytes(v, 8, what);

function encodeItems(items: readonly ExtensionItem[]): Uint8Array {
  const body = concat(items.flatMap((x) => [u8(x.critical ? 1 : 0, 'item flags'), u16(x.type, 'item type'), u16(x.value.length, 'item length'), x.value]));
  return concat([u32(body.length, 'extension items length'), body]);
}

export function encodeTcpcl(m: TcpclMessage): Uint8Array {
  switch (m.kind) {
    case 'contact': return concat([MAGIC, Uint8Array.of(VERSION, m.canTls ? 1 : 0)]);
    case 'sess-init': {
      const id = new TextEncoder().encode(m.nodeId);
      return concat([u8(MessageType.sessInit, 'type'), u16(m.keepaliveS, 'keepalive'), u64(m.segmentMru, 'segment MRU'), u64(m.transferMru, 'transfer MRU'), u16(id.length, 'node id length'), id, encodeItems(m.extensions)]);
    }
    case 'sess-term': return concat([u8(MessageType.sessTerm, 'type'), u8(m.reply ? 1 : 0, 'flags'), u8(m.reason, 'reason')]);
    case 'segment': {
      if (m.flags & ~3) throw new RangeError('a segment has only the start and end flags');
      const start = Boolean(m.flags & SegmentFlag.start);
      if (!start && m.extensions.length) throw new RangeError('only the first segment of a transfer can have extension items');
      return concat([u8(MessageType.segment, 'type'), u8(m.flags, 'flags'), u64(m.transferId, 'transfer id'), ...(start ? [encodeItems(m.extensions)] : []), u64(m.data.length, 'data length'), m.data]);
    }
    case 'ack': return concat([u8(MessageType.ack, 'type'), u8(m.flags, 'flags'), u64(m.transferId, 'transfer id'), u64(m.length, 'acknowledged length')]);
    case 'refuse': return concat([u8(MessageType.refuse, 'type'), u8(m.reason, 'reason'), u64(m.transferId, 'transfer id')]);
    case 'keepalive': return Uint8Array.of(MessageType.keepalive);
    case 'reject': return concat([u8(MessageType.reject, 'type'), u8(m.reason, 'reason'), u8(m.rejectedType, 'rejected type')]);
  }
}

export type TcpclProblem =
  | { reason: 'bad-magic' }
  | { reason: 'version'; version: number }
  | { reason: 'unknown-type'; type: number }
  | { reason: 'too-large'; size: Uint }
  | { reason: 'malformed'; detail: string };

class Stop extends Error {
  readonly problem: TcpclProblem;
  constructor(problem: TcpclProblem) { super(problem.reason); this.problem = problem; }
}
/** Thrown inside the decoder when the buffer must hold at least `need` bytes to go on. */
class NeedMore extends Error {
  readonly need: number;
  constructor(need: number) { super('need more'); this.need = need; }
}

class Cursor {
  pos = 0;
  readonly bytes: Uint8Array;
  readonly max: number;
  constructor(bytes: Uint8Array, max: number) { this.bytes = bytes; this.max = max; }
  take(n: Uint): Uint8Array {
    if (n > this.max) throw new Stop({ reason: 'too-large', size: n });
    const end = this.pos + Number(n);
    if (end > this.bytes.length) throw new NeedMore(end);
    return this.bytes.slice(this.pos, this.pos = end);
  }
  uint(size: number): Uint { return readUint(this.take(size)); }
  small(size: number): number { return Number(this.uint(size)); }
  items(): ExtensionItem[] {
    const c = new Cursor(this.take(this.uint(4)), this.max);
    const out: ExtensionItem[] = [];
    try {
      while (c.pos < c.bytes.length) out.push({ critical: Boolean(c.small(1) & 1), type: c.small(2), value: c.take(c.small(2)) });
    } catch (e) {
      if (e instanceof NeedMore || e instanceof Stop) throw new Stop({ reason: 'malformed', detail: 'extension items do not fit their total length' });
      throw e;
    }
    return out;
  }
}

function readContact(c: Cursor): TcpclMessage {
  // Compare as far as the bytes go, so that a wrong protocol fails on its first byte.
  if (c.bytes.subarray(0, 4).some((b, i) => b !== MAGIC[i])) throw new Stop({ reason: 'bad-magic' });
  c.take(4);
  const version = c.small(1);
  if (version !== VERSION) throw new Stop({ reason: 'version', version });
  return { kind: 'contact', canTls: Boolean(c.small(1) & 1) };
}

function readMessage(c: Cursor): TcpclMessage {
  const type = c.small(1);
  switch (type) {
    case MessageType.sessInit: {
      const keepaliveS = c.small(2); const segmentMru = c.uint(8); const transferMru = c.uint(8);
      return { kind: 'sess-init', keepaliveS, segmentMru, transferMru, nodeId: utf8(c.take(c.small(2))), extensions: c.items() };
    }
    case MessageType.sessTerm: return { kind: 'sess-term', reply: Boolean(c.small(1) & 1), reason: c.small(1) };
    case MessageType.segment: {
      const flags = c.small(1); const transferId = c.uint(8);
      return { kind: 'segment', flags, transferId, extensions: flags & SegmentFlag.start ? c.items() : [], data: c.take(c.uint(8)) };
    }
    case MessageType.ack: return { kind: 'ack', flags: c.small(1), transferId: c.uint(8), length: c.uint(8) };
    case MessageType.refuse: return { kind: 'refuse', reason: c.small(1), transferId: c.uint(8) };
    case MessageType.keepalive: return { kind: 'keepalive' };
    case MessageType.reject: return { kind: 'reject', reason: c.small(1), rejectedType: c.small(1) };
    default: throw new Stop({ reason: 'unknown-type', type });
  }
}

/**
 * Turns the bytes from one side of a TCP connection into messages. The contact header comes first.
 * Give it pieces of any size. After a problem it stays stopped, because the start of the next message is not known.
 */
export class TcpclDecoder {
  problem: TcpclProblem | undefined;
  private chunks: Uint8Array[] = [];
  private held = 0;
  private need = 1;
  private greeted = false;
  private readonly maxField: number;

  /** `maxFieldBytes` limits the data of one segment and one list of extension items. Default 16 MiB. */
  constructor({ maxFieldBytes = 16 * 1024 * 1024 }: { maxFieldBytes?: number } = {}) { this.maxField = maxFieldBytes; }

  /** Bytes of an unfinished message. */
  get pending(): number { return this.held; }

  /** Add bytes and get the messages that are now complete. Look at `problem` afterwards. */
  push(bytes: Uint8Array): TcpclMessage[] {
    const out: TcpclMessage[] = [];
    if (this.problem || !bytes.length) return out;
    this.chunks.push(plain(bytes).slice());
    this.held += bytes.length;
    if (this.held < this.need) return out;
    let buffer = this.chunks.length === 1 ? this.chunks[0] : concat(this.chunks);
    try {
      this.need = 1;
      while (buffer.length) {
        const c = new Cursor(buffer, this.maxField);
        out.push(this.greeted ? readMessage(c) : readContact(c));
        this.greeted = true;
        buffer = buffer.subarray(c.pos);
      }
    } catch (e) {
      if (e instanceof NeedMore) this.need = e.need;
      else if (e instanceof Stop) this.problem = e.problem;
      else if (e instanceof WireError) this.problem = { reason: 'malformed', detail: e.message };
      else throw e;
    }
    this.chunks = this.problem ? [] : [buffer];
    this.held = this.problem ? 0 : buffer.length;
    return out;
  }
}
