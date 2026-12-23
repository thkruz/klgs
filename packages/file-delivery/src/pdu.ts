// PDU formats of CCSDS 727.0-B-5 section 5, and the PDU CRC of section 4.1.
import { appendCrc16, crc16 } from '@klgs/link-frames/crc';
import { CfdpError, fail, int } from './errors';

/** Condition codes, table 5-5. */
export const Condition = {
  noError: 0, positiveAckLimit: 1, keepAliveLimit: 2, invalidTransmissionMode: 3, filestoreRejection: 4,
  fileChecksumFailure: 5, fileSizeError: 6, nakLimit: 7, inactivity: 8, invalidFileStructure: 9, checkLimit: 10,
  unsupportedChecksumType: 11, suspendReceived: 14, cancelReceived: 15,
} as const;
export type ConditionCode = number;

export const TlvType = { filestoreRequest: 0, filestoreResponse: 1, messageToUser: 2, faultHandlerOverride: 4, flowLabel: 5, entityId: 6 } as const;

/** Most TLVs, and most segment requests, that one PDU may carry here. */
export const MAX_TLVS = 64;
export const MAX_SEGMENT_REQUESTS = 4096;

export interface Tlv { type: number; value: Uint8Array }
export interface Range { start: number; end: number }

export type Direction = 'toReceiver' | 'toSender';
export type Mode = 'acknowledged' | 'unacknowledged';
export type DeliveryCode = 'complete' | 'incomplete';
export type FileStatus = 'discarded' | 'rejected' | 'retained' | 'unreported';
export type AckStatus = 'undefined' | 'active' | 'terminated' | 'unrecognized';

/** Fixed header, table 5-1. */
export interface Header {
  direction: Direction;
  mode: Mode;
  crc: boolean;
  largeFile: boolean;
  /** Record boundaries are kept. Always false in a file directive. */
  segmentationControl: boolean;
  /** Octets in each entity ID, 1 to 8. Left out on encode, the smallest that fits. */
  entityIdLength?: number;
  /** Octets in the transaction sequence number, 1 to 8. */
  sequenceLength?: number;
  sourceId: bigint;
  sequenceNumber: bigint;
  destinationId: bigint;
}

export type PduBody =
  | { type: 'metadata'; closureRequested: boolean; checksumType: number; fileSize: number; sourceName: string; destinationName: string; options: Tlv[] }
  | { type: 'fileData'; offset: number; data: Uint8Array; segmentMetadata?: { recordState: number; metadata: Uint8Array } }
  | { type: 'eof'; condition: ConditionCode; checksum: number; fileSize: number; faultLocation?: bigint }
  | { type: 'finished'; condition: ConditionCode; delivery: DeliveryCode; fileStatus: FileStatus; filestoreResponses: Tlv[]; faultLocation?: bigint }
  | { type: 'ack'; directive: 'eof' | 'finished'; condition: ConditionCode; status: AckStatus }
  | { type: 'nak'; scope: Range; requests: Range[] }
  | { type: 'prompt'; response: 'nak' | 'keepAlive' }
  | { type: 'keepAlive'; progress: number };

export type Pdu = Header & PduBody;

const CODE = { eof: 4, finished: 5, ack: 6, metadata: 7, nak: 8, prompt: 9, keepAlive: 12 } as const;
const FILE_STATUS: FileStatus[] = ['discarded', 'rejected', 'retained', 'unreported'];
const ACK_STATUS: AckStatus[] = ['undefined', 'active', 'terminated', 'unrecognized'];
const utf8 = new TextEncoder();
const text = new TextDecoder();

/** Fewest octets that hold an entity ID or a sequence number. */
export function idLength(v: bigint): number {
  if (v < 0n || v >= 1n << 64n) fail('field', `ID ${v} does not fit in 8 octets`);
  let n = 1;
  while (v >= 1n << BigInt(8 * n)) n++;
  return n;
}

export function idBytes(v: bigint, length = idLength(v)): Uint8Array {
  if (int(length, 'ID length', 8, 1) < idLength(v)) fail('field', `ID ${v} does not fit in ${length} octets`);
  const out = new Uint8Array(length);
  for (let i = length - 1; i >= 0; i--, v >>= 8n) out[i] = Number(v & 0xffn);
  return out;
}

const idValue = (b: Uint8Array): bigint => b.reduce((v, x) => (v << 8n) | BigInt(x), 0n);

/** Collects octets. */
class Writer {
  private readonly out: number[] = [];
  u8(v: number): void { this.out.push(v & 0xff); }
  u32(v: number): void { this.u8(v >>> 24); this.u8(v >>> 16); this.u8(v >>> 8); this.u8(v); }
  bytes(b: Uint8Array): void { for (const x of b) this.out.push(x); }
  /** A File-Size Sensitive field, 5.1.10. */
  fss(v: number, large: boolean): void {
    int(v, 'size or offset', large ? Number.MAX_SAFE_INTEGER : 0xffffffff);
    if (large) this.u32(Math.floor(v / 0x100000000));
    this.u32(v % 0x100000000);
  }
  lv(b: Uint8Array): void { int(b.length, 'LV length', 255); this.u8(b.length); this.bytes(b); }
  tlv(t: Tlv): void { this.u8(int(t.type, 'TLV type', 255)); this.lv(t.value); }
  tlvs(list: Tlv[]): void {
    if (list.length > MAX_TLVS) fail('limit', `${list.length} TLVs`);
    for (const t of list) this.tlv(t);
  }
  get length(): number { return this.out.length; }
  take(): Uint8Array { return Uint8Array.from(this.out); }
}

/** Reads octets and never past the end. */
class Reader {
  private at = 0;
  constructor(private readonly data: Uint8Array) {}
  get left(): number { return this.data.length - this.at; }
  take(n: number): Uint8Array {
    if (n > this.left) fail('truncated', `${n} octets wanted, ${this.left} left`);
    return this.data.subarray(this.at, (this.at += n));
  }
  u8(): number { return this.take(1)[0]!; }
  u32(): number { return this.take(4).reduce((v, x) => v * 256 + x, 0); }
  fss(large: boolean): number {
    const v = large ? this.u32() * 0x100000000 + this.u32() : this.u32();
    if (!Number.isSafeInteger(v)) fail('limit', 'size or offset above 2^53');
    return v;
  }
  lv(): Uint8Array { return this.take(this.u8()).slice(); }
  tlvs(): Tlv[] {
    const list: Tlv[] = [];
    while (this.left > 0) {
      if (list.length >= MAX_TLVS) fail('limit', `more than ${MAX_TLVS} TLVs`);
      list.push({ type: this.u8(), value: this.lv() });
    }
    return list;
  }
  end(): void { if (this.left) fail('length', `${this.left} octets after the last field`); }
}

function body(pdu: Pdu, w: Writer): void {
  const large = pdu.largeFile;
  const location = (v: bigint | undefined) => { if (v !== undefined) w.tlv({ type: TlvType.entityId, value: idBytes(v, pdu.entityIdLength) }); };
  if (pdu.type === 'fileData') {
    const m = pdu.segmentMetadata;
    if (m) {
      w.u8((int(m.recordState, 'record continuation state', 3) << 6) | int(m.metadata.length, 'segment metadata length', 63));
      w.bytes(m.metadata);
    }
    w.fss(pdu.offset, large);
    w.bytes(pdu.data);
    return;
  }
  w.u8(CODE[pdu.type]);
  switch (pdu.type) {
    case 'metadata':
      w.u8((pdu.closureRequested ? 0x40 : 0) | int(pdu.checksumType, 'checksum type', 15));
      w.fss(pdu.fileSize, large);
      w.lv(utf8.encode(pdu.sourceName));
      w.lv(utf8.encode(pdu.destinationName));
      w.tlvs(pdu.options);
      return;
    case 'eof':
      w.u8(int(pdu.condition, 'condition', 15) << 4);
      w.u32(int(pdu.checksum, 'checksum', 0xffffffff));
      w.fss(pdu.fileSize, large);
      location(pdu.faultLocation);
      return;
    case 'finished':
      w.u8((int(pdu.condition, 'condition', 15) << 4) | (pdu.delivery === 'incomplete' ? 4 : 0) | FILE_STATUS.indexOf(pdu.fileStatus));
      w.tlvs(pdu.filestoreResponses);
      location(pdu.faultLocation);
      return;
    case 'ack':
      // The subtype is 1 for the ACK of a Finished PDU and 0 otherwise.
      w.u8((CODE[pdu.directive] << 4) | (pdu.directive === 'finished' ? 1 : 0));
      w.u8((int(pdu.condition, 'condition', 15) << 4) | ACK_STATUS.indexOf(pdu.status));
      return;
    case 'nak':
      if (pdu.requests.length > MAX_SEGMENT_REQUESTS) fail('limit', `${pdu.requests.length} segment requests`);
      for (const r of [pdu.scope, ...pdu.requests]) { w.fss(r.start, large); w.fss(r.end, large); }
      return;
    case 'prompt':
      w.u8(pdu.response === 'keepAlive' ? 0x80 : 0);
      return;
    case 'keepAlive':
      w.fss(pdu.progress, large);
  }
}

export function encodePdu(pdu: Pdu): Uint8Array {
  const idLen = pdu.entityIdLength ?? Math.max(idLength(pdu.sourceId), idLength(pdu.destinationId));
  const seqLen = pdu.sequenceLength ?? idLength(pdu.sequenceNumber);
  const data = new Writer();
  body({ ...pdu, entityIdLength: idLen }, data);
  const field = data.take();
  const length = field.length + (pdu.crc ? 2 : 0);
  if (length > 0xffff) fail('length', `PDU data field of ${length} octets`);

  const w = new Writer();
  w.u8(0x20 | (pdu.type === 'fileData' ? 0x10 : 0) | (pdu.direction === 'toSender' ? 0x08 : 0)
    | (pdu.mode === 'unacknowledged' ? 0x04 : 0) | (pdu.crc ? 0x02 : 0) | (pdu.largeFile ? 0x01 : 0));
  w.u8(length >> 8);
  w.u8(length);
  w.u8((pdu.type === 'fileData' && pdu.segmentationControl ? 0x80 : 0) | ((int(idLen, 'entity ID length', 8, 1) - 1) << 4)
    | (pdu.type === 'fileData' && pdu.segmentMetadata ? 0x08 : 0) | (int(seqLen, 'sequence number length', 8, 1) - 1));
  w.bytes(idBytes(pdu.sourceId, idLen));
  w.bytes(idBytes(pdu.sequenceNumber, seqLen));
  w.bytes(idBytes(pdu.destinationId, idLen));
  w.bytes(field);
  const out = w.take();
  if (!pdu.crc) return out;
  // The length field already counts the CRC; appendCrc16 adds it.
  return appendCrc16(out);
}

function directive(header: Header, r: Reader): PduBody {
  const large = header.largeFile;
  const code = r.u8();
  const location = (tlvs: Tlv[]): { faultLocation?: bigint } => {
    const t = tlvs.find((x) => x.type === TlvType.entityId);
    if (!t) return {};
    if (t.value.length < 1 || t.value.length > 8) fail('field', 'entity ID TLV length');
    return { faultLocation: idValue(t.value) };
  };
  switch (code) {
    case CODE.metadata: {
      const flags = r.u8();
      const fileSize = r.fss(large);
      const sourceName = text.decode(r.lv());
      const destinationName = text.decode(r.lv());
      return { type: 'metadata', closureRequested: (flags & 0x40) !== 0, checksumType: flags & 0x0f, fileSize, sourceName, destinationName, options: r.tlvs() };
    }
    case CODE.eof: {
      const condition = r.u8() >> 4;
      const checksum = r.u32();
      const fileSize = r.fss(large);
      return { type: 'eof', condition, checksum, fileSize, ...location(r.tlvs()) };
    }
    case CODE.finished: {
      const b = r.u8();
      const tlvs = r.tlvs();
      return {
        type: 'finished', condition: b >> 4, delivery: b & 4 ? 'incomplete' : 'complete', fileStatus: FILE_STATUS[b & 3]!,
        filestoreResponses: tlvs.filter((t) => t.type === TlvType.filestoreResponse), ...location(tlvs),
      };
    }
    case CODE.ack: {
      const of = r.u8() >> 4;
      const b = r.u8();
      if (of !== CODE.eof && of !== CODE.finished) fail('field', `ACK of directive ${of}`);
      r.end();
      return { type: 'ack', directive: of === CODE.eof ? 'eof' : 'finished', condition: b >> 4, status: ACK_STATUS[b & 3]! };
    }
    case CODE.nak: {
      const scope = { start: r.fss(large), end: r.fss(large) };
      const requests: Range[] = [];
      while (r.left > 0) {
        if (requests.length >= MAX_SEGMENT_REQUESTS) fail('limit', `more than ${MAX_SEGMENT_REQUESTS} segment requests`);
        requests.push({ start: r.fss(large), end: r.fss(large) });
      }
      return { type: 'nak', scope, requests };
    }
    case CODE.prompt: {
      const response = r.u8() & 0x80 ? 'keepAlive' : 'nak';
      r.end();
      return { type: 'prompt', response };
    }
    case CODE.keepAlive: {
      const progress = r.fss(large);
      r.end();
      return { type: 'keepAlive', progress };
    }
    default:
      return fail('field', `directive code ${code}`);
  }
}

/** One PDU that fills `bytes` exactly. Throws `CfdpError` for anything else. */
export function decodePdu(bytes: Uint8Array): Pdu {
  if (!(bytes instanceof Uint8Array)) throw new CfdpError('field', 'a PDU is a Uint8Array');
  const head = new Reader(bytes);
  const b0 = head.u8();
  if (b0 >> 5 !== 1) fail('version', `CFDP version ${b0 >> 5}`);
  const length = head.u8() * 256 + head.u8();
  const b3 = head.u8();
  const entityIdLength = ((b3 >> 4) & 7) + 1;
  const sequenceLength = (b3 & 7) + 1;
  const sourceId = idValue(head.take(entityIdLength));
  const sequenceNumber = idValue(head.take(sequenceLength));
  const destinationId = idValue(head.take(entityIdLength));
  if (head.left !== length) fail('length', `data field says ${length} octets, ${head.left} follow`);
  const fileData = (b0 & 0x10) !== 0;
  const crc = (b0 & 0x02) !== 0;
  let field = head.take(length);
  if (crc) {
    if (length < 2 || crc16(bytes) !== 0) fail('crc', 'PDU CRC does not match');
    field = field.subarray(0, length - 2);
  }
  const header: Header = {
    direction: b0 & 0x08 ? 'toSender' : 'toReceiver', mode: b0 & 0x04 ? 'unacknowledged' : 'acknowledged', crc,
    largeFile: (b0 & 0x01) !== 0, segmentationControl: fileData && (b3 & 0x80) !== 0,
    entityIdLength, sequenceLength, sourceId, sequenceNumber, destinationId,
  };
  const r = new Reader(field);
  if (!fileData) return { ...header, ...directive(header, r) };
  let segmentMetadata: { recordState: number; metadata: Uint8Array } | undefined;
  if (b3 & 0x08) {
    const b = r.u8();
    segmentMetadata = { recordState: b >> 6, metadata: r.take(b & 63).slice() };
  }
  const offset = r.fss(header.largeFile);
  const data = r.take(r.left).slice();
  if (!Number.isSafeInteger(offset + data.length)) fail('limit', 'segment ends above 2^53');
  return { ...header, type: 'fileData', offset, data, ...(segmentMetadata ? { segmentMetadata } : {}) };
}

/** The messages to user among Metadata options. */
export const messagesToUser = (options: Tlv[]): Uint8Array[] => options.filter((t) => t.type === TlvType.messageToUser).map((t) => t.value);
export const messageToUser = (value: Uint8Array): Tlv => ({ type: TlvType.messageToUser, value });
