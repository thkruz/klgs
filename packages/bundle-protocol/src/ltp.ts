// Licklider Transmission Protocol segments, RFC 5326 section 3. One segment is one datagram.
import { WireError, checkUint, concat, plain } from './bytes';
import type { Uint } from './bytes';
import { decodeSdnv, encodeSdnv } from './sdnv';

export const LTP_UDP_PORT = 1113;
/** Client service id of the Bundle Protocol. */
export const LTP_BUNDLE_SERVICE = 1;

/** Segment type codes of data segments, section 3.1.2. The red part is sent reliably and the green part is not. */
export const DataType = { red: 0, redCheckpoint: 1, redEnd: 2, redEndOfBlock: 3, green: 4, greenEndOfBlock: 7 } as const;
export type DataTypeCode = 0 | 1 | 2 | 3 | 4 | 7;
export const CancelReason = { userCanceled: 0, unreachable: 1, retransmissionLimit: 2, miscolored: 3, systemCanceled: 4, retransmissionCycles: 5 } as const;

export interface SessionId { engine: Uint; number: Uint }
export interface LtpExtension { tag: number; value: Uint8Array }
/** A run of received bytes. `offset` counts from the lower bound of the report. */
export interface Claim { offset: number; length: number }

interface Common { session: SessionId; headerExtensions?: LtpExtension[]; trailerExtensions?: LtpExtension[] }
export interface DataSegment extends Common {
  kind: 'data'; type: DataTypeCode; service: number; offset: number; data: Uint8Array;
  /** Present if and only if the type is 1, 2 or 3. `report` is the report that this checkpoint answers, or zero. */
  checkpoint?: { serial: number; report: number };
}
export interface ReportSegment extends Common {
  kind: 'report'; serial: number;
  /** Serial of the checkpoint that this report answers, or zero. */
  checkpoint: number;
  upper: number; lower: number; claims: Claim[];
}
export interface ReportAckSegment extends Common { kind: 'report-ack'; serial: number }
export interface CancelSegment extends Common { kind: 'cancel'; by: 'sender' | 'receiver'; reason: number }
export interface CancelAckSegment extends Common { kind: 'cancel-ack'; by: 'sender' | 'receiver' }
export type LtpSegment = DataSegment | ReportSegment | ReportAckSegment | CancelSegment | CancelAckSegment;

const isCheckpoint = (type: number) => type >= 1 && type <= 3;

function claimProblem(r: Pick<ReportSegment, 'upper' | 'lower' | 'claims'>): string | undefined {
  if (r.lower >= r.upper) return 'the lower bound is not below the upper bound';
  if (!r.claims.length) return 'a report needs at least one claim';
  let end = -1;
  for (const c of r.claims) {
    if (c.length < 1) return 'a claim is empty';
    if (c.offset <= end) return 'claims overlap, touch or are out of order';
    end = c.offset + c.length;
    if (r.lower + end > r.upper) return 'a claim goes past the upper bound';
  }
  return undefined;
}

function encodeExtensions(list: readonly LtpExtension[]): Uint8Array {
  if (list.length > 15) throw new RangeError('at most 15 extensions');
  return concat(list.flatMap((x) => { checkUint(x.tag, 'extension tag', 255n); return [Uint8Array.of(x.tag), encodeSdnv(x.value.length), x.value]; }));
}

function content(s: LtpSegment): [type: number, body: Uint8Array] {
  const sdnvs = (...v: Uint[]) => concat(v.map(encodeSdnv));
  switch (s.kind) {
    case 'data': {
      if (!Object.values(DataType).includes(s.type)) throw new RangeError(`unknown data segment type ${s.type}`);
      if (isCheckpoint(s.type) !== Boolean(s.checkpoint)) throw new RangeError('segment types 1 to 3, and no others, need checkpoint serial numbers');
      if (s.checkpoint?.serial === 0) throw new RangeError('a checkpoint serial number cannot be zero');
      return [s.type, concat([sdnvs(s.service, s.offset, s.data.length, ...(s.checkpoint ? [s.checkpoint.serial, s.checkpoint.report] : [])), s.data])];
    }
    case 'report': {
      const problem = s.serial === 0 ? 'a report serial number cannot be zero' : claimProblem(s);
      if (problem) throw new RangeError(problem);
      return [8, sdnvs(s.serial, s.checkpoint, s.upper, s.lower, s.claims.length, ...s.claims.flatMap((c) => [c.offset, c.length]))];
    }
    case 'report-ack': return [9, sdnvs(s.serial)];
    case 'cancel': checkUint(s.reason, 'cancel reason', 255n); return [s.by === 'sender' ? 12 : 14, Uint8Array.of(s.reason)];
    case 'cancel-ack': return [s.by === 'sender' ? 13 : 15, new Uint8Array(0)];
  }
}

export function encodeLtp(s: LtpSegment): Uint8Array {
  const [type, body] = content(s);
  const head = s.headerExtensions ?? []; const tail = s.trailerExtensions ?? [];
  const [h, t] = [encodeExtensions(head), encodeExtensions(tail)];
  return concat([Uint8Array.of(type), encodeSdnv(s.session.engine), encodeSdnv(s.session.number), Uint8Array.of((head.length << 4) | tail.length), h, body, t]);
}

export function decodeLtp(bytes: Uint8Array): LtpSegment {
  const b = plain(bytes);
  let pos = 0;
  const take = (n: number) => {
    if (n > b.length - pos) throw new WireError('LTP segment ends too early');
    return b.slice(pos, pos += n);
  };
  const uint = () => { const r = decodeSdnv(b, pos); pos = r.next; return r.value; };
  const num = (what: string) => {
    const v = uint();
    if (typeof v === 'bigint') throw new WireError(`${what} is above 2^53 - 1`);
    return v;
  };
  const extensions = (n: number) => Array.from({ length: n }, (): LtpExtension => ({ tag: take(1)[0], value: take(num('extension length')) }));

  const control = take(1)[0]; const type = control & 15;
  if (control >> 4 !== 0) throw new WireError('LTP version is not 0');
  const session = { engine: uint(), number: uint() };
  const counts = take(1)[0];
  const headerExtensions = extensions(counts >> 4);
  const body = (): LtpSegment => {
    switch (type) {
      case 0: case 1: case 2: case 3: case 4: case 7: {
        const service = num('client service id'); const offset = num('offset'); const length = num('length');
        const checkpoint = isCheckpoint(type) ? { serial: num('checkpoint serial'), report: num('report serial') } : undefined;
        if (checkpoint?.serial === 0) throw new WireError('checkpoint serial number is zero');
        if (!Number.isSafeInteger(offset + length)) throw new WireError('the end of the data is above 2^53 - 1');
        return { kind: 'data', type, session, service, offset, data: take(length), ...(checkpoint && { checkpoint }) };
      }
      case 8: {
        const serial = num('report serial'); const checkpoint = num('checkpoint serial'); const upper = num('upper bound'); const lower = num('lower bound');
        const count = num('claim count');
        // Every claim takes at least two bytes.
        if (count > (b.length - pos) / 2) throw new WireError('LTP segment ends too early');
        const claims = Array.from({ length: count }, (): Claim => ({ offset: num('claim offset'), length: num('claim length') }));
        const problem = serial === 0 ? 'report serial number is zero' : claimProblem({ upper, lower, claims });
        if (problem) throw new WireError(problem);
        return { kind: 'report', session, serial, checkpoint, upper, lower, claims };
      }
      case 9: return { kind: 'report-ack', session, serial: num('report serial') };
      case 12: case 14: return { kind: 'cancel', session, by: type === 12 ? 'sender' : 'receiver', reason: take(1)[0] };
      case 13: case 15: return { kind: 'cancel-ack', session, by: type === 13 ? 'sender' : 'receiver' };
      default: throw new WireError(`LTP segment type ${type} is not defined`);
    }
  };
  const s = body();
  const trailerExtensions = extensions(counts & 15);
  if (pos !== b.length) throw new WireError('extra bytes after the LTP segment');
  if (headerExtensions.length) s.headerExtensions = headerExtensions;
  if (trailerExtensions.length) s.trailerExtensions = trailerExtensions;
  return s;
}
