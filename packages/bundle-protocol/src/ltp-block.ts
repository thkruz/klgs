// Split a block into LTP segments, repair it from reports, and join it again: RFC 5326 sections 6.11, 6.13 and 6.21.
// Timers, sending again after silence, and retry limits belong to the caller.
import { checkUint } from './bytes';
import { CancelReason, DataType, LTP_BUNDLE_SERVICE } from './ltp';
import type { CancelAckSegment, CancelSegment, Claim, DataSegment, DataTypeCode, LtpSegment, ReportAckSegment, ReportSegment, SessionId } from './ltp';

export interface SplitOptions {
  session: SessionId;
  /** Most data bytes in one segment. The segment headers come on top. */
  maxData: number;
  /** Serial of the first checkpoint, above zero. RFC 5326 wants a random number here. */
  firstCheckpoint: number;
  /** How many bytes from the start are red. Default: all. */
  redLength?: number;
  /** Default 1, bundles. */
  service?: number;
}

const sameSession = (a: SessionId, b: SessionId) => BigInt(a.engine) === BigInt(b.engine) && BigInt(a.number) === BigInt(b.number);

function checkOptions(block: Uint8Array, o: Pick<SplitOptions, 'maxData' | 'redLength'>): number {
  const red = o.redLength ?? block.length;
  if (!block.length) throw new RangeError('the block is empty');
  if (!Number.isInteger(o.maxData) || o.maxData < 1) throw new RangeError('maxData must be a whole number above zero');
  if (Number(checkUint(red, 'red length')) > block.length) throw new RangeError('the red part is longer than the block');
  return red;
}

/** The segments of a new block in sending order. The last red segment is the only checkpoint. */
export function splitBlock(block: Uint8Array, o: SplitOptions): DataSegment[] {
  const red = checkOptions(block, o); const service = o.service ?? LTP_BUNDLE_SERVICE;
  const out: DataSegment[] = [];
  for (let offset = 0; offset < block.length;) {
    const isRed = offset < red;
    const end = Math.min(offset + o.maxData, isRed ? red : block.length);
    const type: DataTypeCode = isRed
      ? (end < red ? DataType.red : end === block.length ? DataType.redEndOfBlock : DataType.redEnd)
      : (end === block.length ? DataType.greenEndOfBlock : DataType.green);
    const s: DataSegment = { kind: 'data', type, session: o.session, service, offset, data: block.slice(offset, end) };
    if (isRed && end === red) s.checkpoint = { serial: o.firstCheckpoint, report: 0 };
    out.push(s);
    offset = end;
  }
  return out;
}

/** The acknowledgment that every report gets, also a repeated one. */
export const acknowledgeReport = (r: ReportSegment): ReportAckSegment => ({ kind: 'report-ack', session: r.session, serial: r.serial });

/** Block offsets that a report says are missing, from its lower to its upper bound. */
export function missingRanges(r: ReportSegment): Claim[] {
  const out: Claim[] = [];
  let at = r.lower;
  for (const c of [...r.claims, { offset: r.upper - r.lower, length: 0 }]) {
    const start = r.lower + c.offset;
    if (start > at) out.push({ offset: at, length: start - at });
    at = start + c.length;
  }
  return out;
}

/**
 * Segments for the data that a report says is missing. Empty when nothing is.
 * `checkpoint` is the serial for the last of them: the last serial used plus one.
 */
export function resendMissing(block: Uint8Array, r: ReportSegment, o: Omit<SplitOptions, 'firstCheckpoint'> & { checkpoint: number }): DataSegment[] {
  const red = checkOptions(block, o); const service = o.service ?? LTP_BUNDLE_SERVICE;
  if (r.upper > red) throw new RangeError('the report goes past the red part');
  const out: DataSegment[] = [];
  for (const gap of missingRanges(r)) {
    for (let offset = gap.offset; offset < gap.offset + gap.length; offset += o.maxData) {
      const end = Math.min(offset + o.maxData, gap.offset + gap.length);
      out.push({ kind: 'data', type: DataType.red, session: o.session, service, offset, data: block.slice(offset, end) });
    }
  }
  const last = out.at(-1);
  if (last) {
    const end = last.offset + last.data.length;
    last.type = end < red ? DataType.redCheckpoint : end === block.length ? DataType.redEndOfBlock : DataType.redEnd;
    last.checkpoint = { serial: o.checkpoint, report: r.serial };
  }
  return out;
}

export interface Received {
  /** `ignored`: another session, not for a receiver, does not fit the block, or the session is over. */
  status: 'added' | 'duplicate' | 'ignored' | 'miscolored' | 'canceled';
  /** Send this back. A repeated checkpoint gets the same report again. */
  reply?: ReportSegment | CancelSegment | CancelAckSegment;
}

/** Collects the segments of one session, in any order and with repeats. */
export class BlockReceiver {
  /** Received runs in order. They do not touch. */
  private runs: { start: number; end: number }[] = [];
  private pieces: DataSegment[] = [];
  private service: number | undefined;
  private redEnd: number | undefined;
  private blockEnd: number | undefined;
  private maxRedOffset = -1;
  private minGreenOffset = Infinity;
  /** Highest byte seen, and highest red byte seen. */
  private top = 0;
  private redTop = 0;
  private reports = new Map<number, ReportSegment>();
  private primaryUpper = 0;
  private nextReport: number;
  readonly session: SessionId;
  canceled = false;

  /** `firstReport` is above zero. RFC 5326 wants a random number here. */
  constructor(session: SessionId, firstReport: number) {
    if (checkUint(firstReport, 'report serial') === 0n) throw new RangeError('a report serial number cannot be zero');
    this.session = session; this.nextReport = firstReport;
  }

  get redComplete(): boolean { return this.redEnd !== undefined && this.covers(0, this.redEnd); }
  get complete(): boolean { return this.blockEnd !== undefined && this.covers(0, this.blockEnd); }

  /** The red part once all of it is here. */
  redPart(): Uint8Array | undefined { return this.redComplete ? this.join(this.redEnd!) : undefined; }
  /** The whole block once all of it is here. Lost green data is never sent again, so a block with a green part can stay incomplete. */
  block(): Uint8Array | undefined { return this.complete ? this.join(this.blockEnd!) : undefined; }

  add(s: LtpSegment): Received {
    if (!sameSession(s.session, this.session)) return { status: 'ignored' };
    if (s.kind === 'cancel' && s.by === 'sender') {
      this.canceled = true;
      return { status: 'canceled', reply: { kind: 'cancel-ack', session: s.session, by: 'sender' } };
    }
    if (s.kind !== 'data' || this.canceled) return { status: 'ignored' };
    const red = s.type <= DataType.redEndOfBlock; const end = s.offset + s.data.length;
    if (red ? s.offset > this.minGreenOffset : s.offset < this.maxRedOffset) {
      this.canceled = true;
      return { status: 'miscolored', reply: { kind: 'cancel', session: s.session, by: 'receiver', reason: CancelReason.miscolored } };
    }
    if (!this.fits(s, red, end)) return { status: 'ignored' };

    this.service = s.service;
    this.top = Math.max(this.top, end);
    if (red) { this.maxRedOffset = Math.max(this.maxRedOffset, s.offset); this.redTop = Math.max(this.redTop, end); }
    else this.minGreenOffset = Math.min(this.minGreenOffset, s.offset);
    if (s.type === DataType.redEnd || s.type === DataType.redEndOfBlock) this.redEnd = end;
    if (s.type === DataType.redEndOfBlock || s.type === DataType.greenEndOfBlock) this.blockEnd = end;

    const duplicate = this.covers(s.offset, end);
    if (!duplicate) { this.pieces.push(s); this.addRun(s.offset, end); }
    const reply = s.checkpoint && this.report(s.checkpoint, end);
    return { status: duplicate ? 'duplicate' : 'added', ...(reply && { reply }) };
  }

  /** False when the segment disagrees with an end of the red part or of the block, or with the client service. */
  private fits(s: DataSegment, red: boolean, end: number): boolean {
    if (this.service !== undefined && s.service !== this.service) return false;
    if (end > (this.blockEnd ?? Infinity)) return false;
    if (red ? end > (this.redEnd ?? Infinity) || end > this.minGreenOffset : s.offset < (this.redEnd ?? this.redTop)) return false;
    const endsRed = s.type === DataType.redEnd || s.type === DataType.redEndOfBlock;
    if (endsRed && (end < this.redTop || (this.redEnd ?? end) !== end)) return false;
    const endsBlock = s.type === DataType.redEndOfBlock || s.type === DataType.greenEndOfBlock;
    return !endsBlock || (end >= this.top && (this.blockEnd ?? end) === end);
  }

  private report(cp: { serial: number; report: number }, upper: number): ReportSegment | undefined {
    const earlier = this.reports.get(cp.serial);
    if (earlier) return earlier;
    const answered = cp.report ? [...this.reports.values()].find((r) => r.serial === cp.report) : undefined;
    const lower = answered ? answered.lower : cp.report ? 0 : this.primaryUpper;
    if (lower >= upper) return undefined;
    const claims = this.runs.map((r) => ({ start: Math.max(r.start, lower), end: Math.min(r.end, upper) }))
      .filter((r) => r.end > r.start).map((r) => ({ offset: r.start - lower, length: r.end - r.start }));
    if (!claims.length) return undefined;
    const report: ReportSegment = { kind: 'report', session: this.session, serial: this.nextReport++, checkpoint: cp.serial, upper, lower, claims };
    this.reports.set(cp.serial, report);
    if (!cp.report) this.primaryUpper = upper;
    return report;
  }

  private covers(start: number, end: number): boolean {
    return start === end || this.runs.some((r) => r.start <= start && r.end >= end);
  }

  private addRun(start: number, end: number): void {
    const apart = this.runs.filter((r) => r.end < start || r.start > end);
    for (const r of this.runs) if (!apart.includes(r)) { start = Math.min(start, r.start); end = Math.max(end, r.end); }
    this.runs = [...apart, { start, end }].sort((a, b) => a.start - b.start);
  }

  private join(length: number): Uint8Array {
    const out = new Uint8Array(length);
    // Backwards, so that the first copy of a byte wins.
    for (const p of [...this.pieces].reverse()) if (p.offset < length) out.set(p.data.subarray(0, length - p.offset), p.offset);
    return out;
  }
}
