// The sending transaction: sections 4.6.1.1, 4.6.3.2, 4.6.4.2, 4.6.6.2, 4.7 and 4.11.
import { ChecksumType, checksumAvailable, modularAdd } from './checksum';
import { fail } from './errors';
import { Condition, idLength } from './pdu';
import type { ConditionCode, Pdu, PduBody, Range, Tlv } from './pdu';
import { RangeSet } from './ranges';
import { Transaction } from './transaction';
import type { Report, Settings } from './transaction';

/** Most separate pieces waiting to be sent again. What a NAK asks for beyond this is dropped: the NAK timer asks again. */
export const MAX_RESEND_RANGES = 1024;
/** Once the whole file has gone out, at most this many file sizes plus this many octets are sent again. */
const REPEAT_FILES = 8;
const REPEAT_FLOOR = 256 * 1024;

/**
 * The file to send. `read` must return exactly `length` octets. A `read` that throws, or returns another
 * number of octets, is a filestore rejection.
 */
export interface FileSource { size: number; read(offset: number, length: number): Uint8Array }

export const bytesSource = (bytes: Uint8Array): FileSource => ({ size: bytes.length, read: (o, n) => bytes.subarray(o, o + n) });

export interface SendRequest {
  sourceId: bigint;
  destinationId: bigint;
  sequenceNumber: bigint;
  entityIdLength?: number;
  sequenceLength?: number;
  file: FileSource;
  sourceName: string;
  destinationName: string;
  /** Class 2 when true (the default), class 1 when false. */
  acknowledged?: boolean;
  /** Class 1 only: ask the receiver for a Finished PDU. */
  closureRequested?: boolean;
  /** Put a CRC on every PDU. */
  crc?: boolean;
  /** A type that is not available is replaced by the modular checksum (4.2.2.8.1). */
  checksumType?: number;
  /** Messages to user and other TLVs of the Metadata PDU. */
  options?: Tlv[];
  settings?: Partial<Settings>;
}

export class Sender extends Transaction {
  private readonly file: FileSource;
  private checksumType: number;
  private readonly metadata: PduBody;
  private metadataDue = true;
  /** Octets sent in the first pass, and their checksum. */
  private sent = 0;
  private sum = 0;
  /** Octets sent again, and whether the last file data was such a repeat. */
  private repeated = 0;
  private repeatedLast = false;
  private readonly resend = new RangeSet();
  /** Ranges looked at while taking NAKs: the measure of that work. */
  nakWork = 0;
  /** The last `read` failed. */
  private stalled = false;
  /** The one EOF repeat after silence has been used. */
  private probed = false;
  private eofDue = true;
  private eofSent = false;
  private eofAcked = false;
  private cancelled: ConditionCode | undefined;
  private acks: PduBody[] = [];
  private promptDue: 'nak' | 'keepAlive' | undefined;
  private ackTimer: number | undefined;
  private retries = 0;
  private checkTimer: number | undefined;
  private inactivityTimer: number | undefined;
  private readonly closure: boolean;

  constructor(request: SendRequest) {
    const { sourceId, destinationId, sequenceNumber, file } = request;
    if (!Number.isSafeInteger(file.size) || file.size < 0) fail('field', 'file size must be a whole number');
    super({
      sourceId, destinationId, sequenceNumber,
      entityIdLength: request.entityIdLength ?? Math.max(idLength(sourceId), idLength(destinationId)),
      sequenceLength: request.sequenceLength ?? idLength(sequenceNumber),
      mode: request.acknowledged === false ? 'unacknowledged' : 'acknowledged',
      crc: request.crc ?? false,
      largeFile: file.size > 0xffffffff,
    }, request.settings);
    this.file = file;
    this.closure = !this.acknowledged && (request.closureRequested ?? false);
    const wanted = request.checksumType ?? ChecksumType.modular;
    this.checksumType = checksumAvailable(wanted) ? wanted : ChecksumType.modular;
    this.metadata = {
      type: 'metadata', closureRequested: this.closure, checksumType: this.checksumType, fileSize: file.size,
      sourceName: request.sourceName, destinationName: request.destinationName, options: request.options ?? [],
    };
    // Refuse a name or option that cannot be encoded now, not at the first nextPdu.
    this.encode(this.metadata);
    if (wanted !== this.checksumType) this.fault(Condition.unsupportedChecksumType, 0);
  }

  report(): Report {
    return { state: this.finishedAll ? 'done' : 'active', condition: this.condition, progress: this.sent, fileSize: this.file.size, suspended: this.suspended, frozen: this.frozen };
  }

  /** True when `nextPdu` has something to give, apart from freeze and suspension. */
  get hasOutput(): boolean {
    if (this.acks.length) return true;
    if (this.finishedAll) return false;
    if (this.cancelled !== undefined) return this.eofDue;
    return this.metadataDue || this.eofDue || this.resend.list.length > 0 || this.promptDue !== undefined;
  }

  /** True while the file has not been through once and can go on. An entity sends one such file at a time. */
  get firstPass(): boolean {
    return !this.finishedAll && this.cancelled === undefined && !this.eofSent && !this.suspended && !this.stalled;
  }

  /** Sends a Prompt PDU: asks the receiver for a NAK or a Keep Alive (class 2). */
  prompt(response: 'nak' | 'keepAlive'): void {
    if (this.acknowledged && !this.finishedAll && this.cancelled === undefined) this.promptDue = response;
  }

  protected cancelling(): boolean { return this.cancelled !== undefined; }

  protected clearOutput(): void {
    this.acks = [];
    this.resend.clear();
    this.metadataDue = this.eofDue = false;
    this.promptDue = undefined;
    this.ackTimer = this.checkTimer = this.inactivityTimer = undefined;
  }

  private complete(condition: ConditionCode): void {
    this.condition = condition;
    this.finishedAll = true;
    this.suspended = false;
    const acks = this.acks;
    this.clearOutput();
    this.acks = acks;
  }

  protected startCancel(condition: ConditionCode): void {
    this.condition = condition;
    this.cancelled = condition;
    this.suspended = false;
    this.resend.clear();
    this.metadataDue = false;
    this.promptDue = undefined;
    this.eofDue = true;
    this.eofAcked = false;
    this.retries = 0;
    this.ackTimer = this.checkTimer = this.inactivityTimer = undefined;
  }

  /** The octets, or undefined after a filestore rejection was declared. */
  private read(offset: number, length: number, nowMs: number): Uint8Array | undefined {
    try {
      const data = this.file.read(offset, length);
      if (data.length === length) {
        this.stalled = false;
        return data;
      }
    } catch {
      // The same as the wrong number of octets.
    }
    this.stalled = true;
    this.fault(Condition.filestoreRejection, nowMs);
    return undefined;
  }

  /** What goes out in place of file data that could not be read: the EOF (cancel), if that is the handler. */
  private unreadable(): PduBody | undefined {
    return this.cancelled !== undefined && !this.finishedAll ? this.issueEof() : undefined;
  }

  private eof(): PduBody {
    const condition = this.cancelled ?? Condition.noError;
    const checksum = this.checksumType === ChecksumType.null ? 0 : this.sum;
    return condition === Condition.noError
      ? { type: 'eof', condition, checksum, fileSize: this.file.size }
      // Cancelled: the size is how far the transfer got (4.11.2.2.1).
      : { type: 'eof', condition, checksum, fileSize: this.sent, faultLocation: this.identity.sourceId };
  }

  private issueEof(): PduBody {
    const pdu = this.eof();
    this.eofDue = false;
    if (this.cancelled === undefined) this.eofSent = true;
    if (this.acknowledged) {
      if (!this.eofAcked) this.ackTimer = this.after(this.settings.ackTimeoutMs + this.extra());
      this.inactivityTimer ??= this.after(this.settings.inactivityMs);
    } else if (this.cancelled !== undefined || !this.closure) {
      const f = this.condition;
      this.complete(f);
      this.emit({ type: 'finished', condition: f, delivery: f === Condition.noError ? 'complete' : 'incomplete', fileStatus: 'unreported' });
    } else {
      this.checkTimer = this.after(this.settings.checkTimeoutMs * this.settings.checkLimit);
    }
    return pdu;
  }

  protected produce(nowMs: number): PduBody | undefined {
    const ack = this.acks.shift();
    if (ack) return ack;
    if (this.finishedAll) return undefined;
    if (this.cancelled !== undefined) return this.eofDue ? this.issueEof() : undefined;
    if (this.suspended) return undefined;
    if (this.promptDue) {
      const response = this.promptDue;
      this.promptDue = undefined;
      return { type: 'prompt', response };
    }
    if (this.metadataDue) {
      this.metadataDue = false;
      return this.metadata;
    }
    // A repeat of the EOF goes before repeated file data.
    if (this.eofSent && this.eofDue) return this.issueEof();
    // While some of the file is still unsent, repeats and new segments take turns.
    const again = this.repeatedLast && this.sent < this.file.size ? undefined : this.resend.shift(this.settings.segmentSize);
    if (again) {
      this.repeatedLast = true;
      // A receiver that keeps asking would otherwise keep the transaction for ever.
      if (this.sent >= this.file.size && this.repeated + again.end - again.start > REPEAT_FILES * this.file.size + REPEAT_FLOOR) {
        this.fault(Condition.nakLimit, nowMs);
        return this.unreadable();
      }
      this.repeated += again.end - again.start;
      const data = this.read(again.start, again.end - again.start, nowMs);
      return data ? { type: 'fileData', offset: again.start, data } : this.unreadable();
    }
    if (this.sent < this.file.size) {
      const offset = this.sent;
      const data = this.read(offset, Math.min(this.settings.segmentSize, this.file.size - offset), nowMs);
      if (!data) return this.unreadable();
      this.sum = modularAdd(this.sum, offset, data);
      this.sent += data.length;
      this.repeatedLast = false;
      return { type: 'fileData', offset, data };
    }
    return this.eofDue ? this.issueEof() : undefined;
  }

  protected handle(pdu: Pdu): void {
    if (pdu.direction !== 'toSender') return;
    if (pdu.type === 'finished') {
      // Always acknowledged, whatever the state (4.7.2).
      if (this.acknowledged && this.acks.length === 0) {
        this.acks.push({ type: 'ack', directive: 'finished', condition: pdu.condition, status: this.ackStatus() });
      }
      // While an EOF (cancel) waits for its ACK, everything else is ignored (4.11.2.2.2 b).
      if (this.finishedAll || this.cancelled !== undefined && this.acknowledged || (!this.acknowledged && !this.closure)) return;
      this.complete(pdu.condition);
      this.emit({ type: 'finished', condition: pdu.condition, delivery: pdu.delivery, fileStatus: pdu.fileStatus });
      return;
    }
    if (this.finishedAll || !this.acknowledged) return;
    if (this.cancelled !== undefined) {
      if (pdu.type === 'ack' && pdu.directive === 'eof' && pdu.condition === this.cancelled) {
        const condition = this.cancelled;
        this.complete(condition);
        this.emit({ type: 'finished', condition, delivery: 'incomplete', fileStatus: 'unreported' });
      }
      return;
    }
    if (this.inactivityTimer !== undefined) this.inactivityTimer = this.after(this.settings.inactivityMs);
    if (pdu.type === 'ack' && pdu.directive === 'eof' && this.eofSent && pdu.condition === Condition.noError) {
      this.eofAcked = true;
      this.eofDue = false;
      this.ackTimer = undefined;
    } else if (pdu.type === 'nak') {
      const size = this.settings.segmentSize;
      const wanted: Range[] = [];
      for (const r of pdu.requests) {
        // Start and end of zero asks for the Metadata PDU. Data not sent yet is on its way anyway.
        if (r.start === 0 && r.end === 0) { this.metadataDue = true; continue; }
        const end = Math.min(r.end, this.sent);
        // Rounded out to segment boundaries (4.6.4.2.2), so that many small requests become few.
        if (r.start < end) wanted.push({ start: r.start - (r.start % size), end: Math.min(this.sent, Math.ceil(end / size) * size) });
      }
      this.nakWork += this.resend.addAll(wanted, MAX_RESEND_RANGES);
    } else if (pdu.type === 'keepAlive') {
      this.emit({ type: 'keepAlive', progress: pdu.progress });
    }
  }

  protected checkTimers(nowMs: number): void {
    if (this.due(this.ackTimer)) {
      this.ackTimer = undefined;
      if (this.retries >= this.settings.ackLimit) {
        if (!this.fault(Condition.positiveAckLimit, nowMs)) return;
        this.retries = 0;
      } else this.retries++;
      this.eofDue = true;
    }
    if (this.due(this.checkTimer)) {
      this.checkTimer = undefined;
      // Class 1 with closure: no Finished PDU came.
      if (this.fault(Condition.checkLimit, nowMs)) this.checkTimer = this.after(this.settings.checkTimeoutMs);
    }
    if (this.due(this.inactivityTimer)) {
      // While there is still something to send, silence from the receiver is normal.
      const busy = this.resend.list.length > 0 || this.metadataDue;
      this.inactivityTimer = this.after(this.settings.inactivityMs);
      if (busy) return;
      // Not in the book: the EOF goes once more, in case the receiver restarted from a state without it.
      if (this.eofAcked && !this.probed) {
        this.probed = true;
        this.eofDue = true;
      } else this.fault(Condition.inactivity, nowMs);
    }
  }
}
