// The receiving transaction: sections 4.6.1.2, 4.6.3.3, 4.6.4.3, 4.6.4.6, 4.6.4.7, 4.6.6.1, 4.7 and 4.11.
import { ChecksumType, checksumAvailable, modularAdd } from './checksum';
import { fail, int } from './errors';
import { Condition, MAX_SEGMENT_REQUESTS } from './pdu';
import type { ConditionCode, DeliveryCode, FileStatus, Mode, Pdu, PduBody, Range, Tlv } from './pdu';
import { RangeSet } from './ranges';
import { Transaction } from './transaction';
import type { Identity, Report, Settings } from './transaction';

/**
 * Where the caller keeps the file octets. Each octet is written once, in any order. A `write` that
 * throws is a filestore rejection. Make writes durable before you save a snapshot.
 */
export interface FileStore { write(offset: number, data: Uint8Array): void }

/** A store in memory. */
export class MemoryStore implements FileStore {
  private buffer = new Uint8Array(0);
  private used = 0;

  write(offset: number, data: Uint8Array): void {
    const end = offset + data.length;
    if (end > this.buffer.length) {
      const next = new Uint8Array(Math.max(end, this.buffer.length * 2));
      next.set(this.buffer);
      this.buffer = next;
    }
    this.buffer.set(data, offset);
    this.used = Math.max(this.used, end);
  }

  bytes(): Uint8Array { return this.buffer.slice(0, this.used); }
}

export interface ReceiverOptions {
  store: FileStore;
  /** Largest file taken. A transaction that goes past it ends with a filestore rejection. */
  maxFileSize: number;
  /** Most separate pieces held. A segment that would add one more is dropped and asked for again later. */
  maxRanges?: number;
  settings?: Partial<Settings>;
}

interface Metadata { checksumType: number; fileSize: number; closureRequested: boolean; sourceName: string; destinationName: string; options: Tlv[] }
interface Finished { condition: ConditionCode; delivery: DeliveryCode; fileStatus: FileStatus; canceled: boolean }

/** A receiving transaction as plain JSON. */
export interface ReceiverSnapshot {
  version: 1;
  sourceId: string;
  sequenceNumber: string;
  destinationId: string;
  entityIdLength: number;
  sequenceLength: number;
  mode: Mode;
  crc: boolean;
  largeFile: boolean;
  clock: { active: number; frozen: boolean; suspended: boolean };
  done: boolean;
  condition: number;
  held: [number, number][];
  sum: number;
  metadata: (Omit<Metadata, 'options'> & { options: { type: number; value: string }[] }) | null;
  eof: { checksum: number; fileSize: number } | null;
  finished: Finished | null;
  finishedDue: boolean;
  /** Where the last NAK sequence ended, and whether one was made. */
  scope?: number;
  asked?: boolean;
  timers: { ack: number | null; nak: number | null; inactivity: number | null; check: number | null };
  counts: { ack: number; nak: number; check: number };
}

const toHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const fromHex = (s: string): Uint8Array => Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));

export class Receiver extends Transaction {
  private readonly store: FileStore;
  private readonly maxFileSize: number;
  private readonly maxRanges: number;
  private readonly held = new RangeSet();
  /** Modular checksum of everything held, kept whatever the type turns out to be. */
  private sum = 0;
  private metadata: Metadata | undefined;
  private eof: { checksum: number; fileSize: number } | undefined;
  private finished: Finished | undefined;
  private finishedDue = false;
  private acks: PduBody[] = [];
  private naks: PduBody[] = [];
  private keepAliveDue = false;
  /** The caller keeps Finished back (not in a snapshot: hold again after a restore). */
  private withheld = false;
  /** Where the last NAK sequence ended. */
  private scope = 0;
  /** A NAK sequence has been made, so missing Metadata has been asked for. */
  private asked = false;
  private ackTimer: number | undefined;
  private ackCount = 0;
  private nakTimer: number | undefined;
  private nakCount = 0;
  private inactivityTimer: number | undefined;
  private checkTimer: number | undefined;
  private checkCount = 0;

  /** `first` is the first PDU that arrived for the transaction. It still has to be given to `receive`. */
  constructor(first: Identity, options: ReceiverOptions) {
    const { sourceId, sequenceNumber, destinationId, entityIdLength, sequenceLength, mode, crc, largeFile } = first;
    super({ sourceId, sequenceNumber, destinationId, entityIdLength, sequenceLength, mode, crc, largeFile }, options.settings);
    this.store = options.store;
    this.maxFileSize = int(options.maxFileSize, 'maximum file size', Number.MAX_SAFE_INTEGER);
    this.maxRanges = int(options.maxRanges ?? 4096, 'maximum ranges', 1_000_000, 1);
    this.inactivityTimer = this.settings.inactivityMs;
  }

  report(): Report {
    return { state: this.finishedAll ? 'done' : 'active', condition: this.condition, progress: this.held.size, fileSize: this.eof?.fileSize ?? this.metadata?.fileSize, suspended: this.suspended, frozen: this.frozen };
  }

  /** The parts of the file held, `end` excluded. */
  get ranges(): Range[] { return this.held.list.map((r) => ({ ...r })); }

  get hasOutput(): boolean {
    return this.acks.length > 0 || (this.finishedDue && !this.suspended && !this.withheld) || (!this.finishedAll && !this.suspended && (this.naks.length > 0 || this.keepAliveDue));
  }

  /** Keeps the Finished PDU back until `release`, while the caller puts the file where it belongs. */
  hold(): void { this.withheld = true; }
  release(): void { this.withheld = false; }

  /** The caller can not keep the file, or no longer wants it: Finished says that delivery is incomplete. */
  reject(nowMs: number, condition: ConditionCode): void {
    this.advance(nowMs);
    this.withheld = false;
    if (this.finishedAll || !this.acknowledged) return;
    this.finished = undefined;
    this.startCancel(condition);
  }

  /** Reception of a class 1 transaction is not frozen (4.12.2.6). */
  override freeze(nowMs: number): void {
    if (this.acknowledged) super.freeze(nowMs);
  }

  protected override maySuspend(): boolean { return this.acknowledged; }
  protected cancelling(): boolean { return this.finished?.canceled === true; }

  protected clearOutput(): void {
    this.acks = [];
    this.naks = [];
    this.finishedDue = this.keepAliveDue = false;
    this.ackTimer = this.nakTimer = this.inactivityTimer = this.checkTimer = undefined;
  }

  private stopReception(): void {
    this.naks = [];
    this.keepAliveDue = false;
    this.nakTimer = this.checkTimer = undefined;
  }

  private close(): void {
    this.finishedAll = true;
    this.suspended = false;
    this.stopReception();
    this.ackTimer = this.inactivityTimer = undefined;
  }

  protected startCancel(condition: ConditionCode): void {
    const completed = this.finished && !this.finished.canceled;
    this.condition = condition;
    this.suspended = false;
    this.stopReception();
    this.finished = {
      condition, canceled: true,
      delivery: completed ? this.finished!.delivery : 'incomplete',
      fileStatus: completed ? this.finished!.fileStatus : condition === Condition.filestoreRejection ? 'rejected' : this.settings.cancelledFileStatus,
    };
    this.ackTimer = undefined;
    this.ackCount = 0;
    if (!completed) this.emitFinished();
    if (this.acknowledged) {
      this.finishedDue = true;
      this.inactivityTimer = this.after(this.settings.inactivityMs);
    } else {
      // Class 1 sends one Finished PDU, and only if closure was asked for.
      this.close();
      this.finishedDue = this.metadata?.closureRequested === true;
    }
  }

  private emitFinished(): void {
    const { condition, delivery, fileStatus } = this.finished!;
    this.emit({ type: 'finished', condition, delivery, fileStatus });
  }

  private finishedPdu(): PduBody {
    const f = this.finished!;
    const located = f.condition !== Condition.noError && f.condition !== Condition.unsupportedChecksumType;
    return {
      type: 'finished', condition: f.condition, delivery: f.delivery, fileStatus: f.fileStatus, filestoreResponses: [],
      ...(located ? { faultLocation: this.identity.destinationId } : {}),
    };
  }

  protected produce(): PduBody | undefined {
    const ack = this.acks.shift();
    if (ack) return ack;
    if (this.finishedDue && !this.suspended && !this.withheld) {
      this.finishedDue = false;
      if (this.acknowledged) this.ackTimer = this.after(this.settings.ackTimeoutMs + this.extra());
      return this.finishedPdu();
    }
    if (this.finishedAll || this.suspended) return undefined;
    if (this.keepAliveDue) {
      this.keepAliveDue = false;
      return { type: 'keepAlive', progress: this.held.end };
    }
    const nak = this.naks.shift();
    // The NAK timer runs from the moment the last PDU of the sequence is sent.
    if (nak && !this.naks.length && this.eof) this.nakTimer = this.nakWait();
    return nak;
  }

  private nakWait(): number {
    const octets = this.held.gaps(0, this.eof!.fileSize, MAX_SEGMENT_REQUESTS).reduce((n, r) => n + r.end - r.start, 0);
    return this.after(this.settings.nakTimeoutMs + this.extra(octets));
  }

  private missing(from: number, to: number): Range[] {
    const gaps = this.held.gaps(from, to, MAX_SEGMENT_REQUESTS - 1);
    return this.metadata ? gaps : [{ start: 0, end: 0 }, ...gaps];
  }

  /** Builds one NAK sequence for [from, to), in as many PDUs as needed (4.6.4.3.3). */
  private nakSequence(from: number, to: number, evenIfEmpty = false): void {
    const requests = this.missing(from, to);
    if (!requests.length && !(evenIfEmpty && !this.naks.length)) return;
    const i = this.identity;
    const field = i.largeFile ? 8 : 4;
    const fixed = 4 + 2 * i.entityIdLength! + i.sequenceLength! + 1 + 2 * field + (i.crc ? 2 : 0);
    const each = Math.max(1, Math.floor((this.settings.maxPduSize - fixed) / (2 * field)));
    // A sequence from zero covers whatever still waits to be sent; any other follows it.
    if (from === 0) this.naks = [];
    let start = from;
    for (let at = 0; at === 0 || at < requests.length; at += each) {
      const part = requests.slice(at, at + each);
      // A list that was cut short ends its scope at the last gap it names.
      const truncated = requests.length >= MAX_SEGMENT_REQUESTS - 1;
      const last = at + each >= requests.length;
      const end = last && !truncated ? to : Math.max(start, part.at(-1)!.end);
      this.naks.push({ type: 'nak', scope: { start, end }, requests: part });
      start = end;
    }
    this.scope = start;
    this.asked = true;
    this.nakTimer = undefined;
  }

  protected handle(pdu: Pdu, nowMs: number): void {
    if (pdu.direction !== 'toReceiver') return;
    if (pdu.type === 'eof' && this.acknowledged && !this.acks.some((a) => a.type === 'ack' && a.condition === pdu.condition)) {
      // Every EOF is acknowledged, whatever the state of the transaction (4.7.2).
      this.acks.push({ type: 'ack', directive: 'eof', condition: pdu.condition, status: this.ackStatus() });
    }
    if (this.finishedAll) return;
    if (pdu.type === 'ack') {
      if (pdu.directive === 'finished' && this.finished && pdu.condition === this.finished.condition) {
        const acks = this.acks;
        this.close();
        this.acks = acks;
        this.finishedDue = false;
      }
      return;
    }
    // A cancellation ignores everything but the acknowledgments (4.11.2.3.2 c).
    if (this.cancelling()) return;
    this.inactivityTimer = this.after(this.settings.inactivityMs);
    if (pdu.type === 'eof' && pdu.condition !== Condition.noError) return this.senderCancelled(pdu.condition);
    if (this.finished) return;
    if (pdu.type === 'prompt') {
      if (this.eof || !this.acknowledged) return;
      if (pdu.response === 'keepAlive') this.keepAliveDue = true;
      else this.nakSequence(this.scope, this.held.end, true);
      return;
    }
    if (pdu.type === 'metadata') this.takeMetadata(pdu, nowMs);
    else if (pdu.type === 'fileData') this.takeData(pdu.offset, pdu.data, nowMs);
    else if (pdu.type === 'eof') this.takeEof(pdu.checksum, pdu.fileSize, nowMs);
    else return;
    this.checkComplete(nowMs);
  }

  private senderCancelled(condition: ConditionCode): void {
    const completed = this.finished !== undefined;
    this.condition = condition;
    const acks = this.acks;
    this.close();
    this.acks = acks;
    this.finishedDue = false;
    if (completed) return;
    this.finished = { condition, delivery: 'incomplete', fileStatus: this.settings.cancelledFileStatus, canceled: true };
    this.emitFinished();
  }

  private takeMetadata(pdu: Extract<Pdu, { type: 'metadata' }>, nowMs: number): void {
    // Repeated Metadata is discarded (4.6.1.2.4).
    if (this.metadata) return;
    const { checksumType, fileSize, closureRequested, sourceName, destinationName, options } = pdu;
    this.metadata = { checksumType, fileSize, closureRequested, sourceName, destinationName, options };
    this.nakCount = 0;
    this.emit({ type: 'metadata', fileSize, sourceName, destinationName, options });
    if (fileSize > this.maxFileSize) { this.fault(Condition.filestoreRejection, nowMs); return; }
    if (fileSize && (this.held.end > fileSize || (this.eof && this.eof.fileSize !== fileSize))) {
      if (!this.fault(Condition.fileSizeError, nowMs)) return;
    }
    if (!checksumAvailable(checksumType)) this.fault(Condition.unsupportedChecksumType, nowMs);
  }

  private takeData(offset: number, data: Uint8Array, nowMs: number): void {
    const end = offset + data.length;
    if (end > this.maxFileSize) { this.fault(Condition.filestoreRejection, nowMs); return; }
    const limit = this.eof?.fileSize ?? (this.metadata?.fileSize || undefined);
    if (limit !== undefined && end > limit) { this.fault(Condition.fileSizeError, nowMs); return; }
    if (!data.length) return;
    if (this.held.list.length >= this.maxRanges && this.held.isIsland(offset, end)) return;
    // Repeated data is discarded (4.6.1.2.7 a): only new parts are stored and counted.
    const fresh = this.held.gaps(offset, end);
    for (const r of fresh) {
      const part = data.subarray(r.start - offset, r.end - offset);
      try {
        this.store.write(r.start, part);
      } catch {
        this.fault(Condition.filestoreRejection, nowMs);
        return;
      }
      this.held.add(r.start, r.end);
      this.sum = modularAdd(this.sum, r.start, part);
      this.nakCount = 0;
      this.emit({ type: 'segment', offset: r.start, length: part.length });
    }
  }

  private takeEof(checksum: number, fileSize: number, nowMs: number): void {
    if (this.eof) return;
    this.eof = { checksum, fileSize };
    this.emit({ type: 'eof', condition: Condition.noError, fileSize });
    if (fileSize > this.maxFileSize) { this.fault(Condition.filestoreRejection, nowMs); return; }
    if (this.held.end > fileSize || (this.metadata?.fileSize && this.metadata.fileSize !== fileSize)) {
      if (!this.fault(Condition.fileSizeError, nowMs)) return;
    }
    const complete = this.metadata !== undefined && this.held.covers(fileSize);
    if (complete) return;
    if (this.acknowledged) {
      // Deferred lost segment detection (4.6.4.6).
      // It goes on from the last NAK sequence, and only if something was not asked for yet (4.6.4.6 a).
      this.nakCount = 0;
      if ((!this.metadata && !this.asked) || this.held.gaps(this.scope, fileSize, 1).length) this.nakSequence(this.scope, fileSize);
      else this.nakTimer = this.nakWait();
    } else {
      this.checkTimer = this.after(this.settings.checkTimeoutMs);
    }
  }

  /** 4.6.1.2.8: with Metadata, every octet and EOF, the checksum decides. */
  private checkComplete(nowMs: number): void {
    const { metadata, eof } = this;
    if (this.finishedAll || this.finished || !metadata || !eof || !this.held.covers(eof.fileSize)) return;
    let condition: ConditionCode = Condition.noError;
    let delivery: DeliveryCode = 'complete';
    if (!checksumAvailable(metadata.checksumType)) condition = Condition.unsupportedChecksumType;
    else if (metadata.checksumType === ChecksumType.modular && this.sum !== eof.checksum) {
      if (!this.fault(Condition.fileChecksumFailure, nowMs)) return;
      delivery = 'incomplete';
    }
    this.stopReception();
    this.condition = condition;
    this.finished = { condition, delivery, fileStatus: 'retained', canceled: false };
    this.emitFinished();
    if (this.acknowledged) this.finishedDue = true;
    else {
      this.close();
      this.finishedDue = metadata.closureRequested;
    }
  }

  protected checkTimers(nowMs: number): void {
    if (this.due(this.ackTimer)) {
      this.ackTimer = undefined;
      if (this.ackCount >= this.settings.ackLimit) {
        if (!this.fault(Condition.positiveAckLimit, nowMs)) return;
        this.ackCount = 0;
      } else this.ackCount++;
      this.finishedDue = true;
    }
    if (this.due(this.nakTimer) && this.eof) {
      this.nakTimer = undefined;
      // Successive expirations with nothing new in between are counted (4.6.4.7).
      if (this.nakCount >= this.settings.nakLimit) {
        if (!this.fault(Condition.nakLimit, nowMs)) return;
        this.nakCount = 0;
      } else this.nakCount++;
      this.nakSequence(0, this.eof.fileSize);
    }
    if (this.due(this.checkTimer)) {
      this.checkTimer = undefined;
      if (++this.checkCount >= this.settings.checkLimit) {
        if (!this.fault(Condition.checkLimit, nowMs)) return;
        this.checkCount = 0;
      }
      this.checkTimer = this.after(this.settings.checkTimeoutMs);
    }
    if (this.due(this.inactivityTimer)) {
      this.inactivityTimer = this.after(this.settings.inactivityMs);
      this.fault(Condition.inactivity, nowMs);
    }
  }

  snapshot(): ReceiverSnapshot {
    const i = this.identity;
    const m = this.metadata;
    return {
      version: 1,
      sourceId: String(i.sourceId), sequenceNumber: String(i.sequenceNumber), destinationId: String(i.destinationId),
      entityIdLength: i.entityIdLength!, sequenceLength: i.sequenceLength!, mode: i.mode, crc: i.crc, largeFile: i.largeFile,
      clock: { active: this.active, frozen: this.frozen, suspended: this.suspended },
      done: this.finishedAll, condition: this.condition,
      held: this.held.list.map((r) => [r.start, r.end]), sum: this.sum,
      metadata: m ? { ...m, options: m.options.map((t) => ({ type: t.type, value: toHex(t.value) })) } : null,
      eof: this.eof ? { ...this.eof } : null,
      finished: this.finished ? { ...this.finished } : null,
      finishedDue: this.finishedDue,
      scope: this.scope, asked: this.asked,
      timers: { ack: this.ackTimer ?? null, nak: this.nakTimer ?? null, inactivity: this.inactivityTimer ?? null, check: this.checkTimer ?? null },
      counts: { ack: this.ackCount, nak: this.nakCount, check: this.checkCount },
    };
  }

  /**
   * Goes on from a snapshot. The store must hold the octets of the ranges in it. Time since it does not
   * count. The first inactivity time after it is doubled, so that the sender's repeat of its EOF, which
   * comes one inactivity time after the last thing it heard, gets here first. Save a snapshot after `receive` or `tick` and before you
   * send what `nextPdu` returns: then nothing has been acknowledged that the snapshot does not know.
   */
  static restore(s: ReceiverSnapshot, options: ReceiverOptions, nowMs: number): Receiver {
    if (s?.version !== 1) fail('version', 'unknown snapshot version');
    const r = new Receiver({
      sourceId: BigInt(s.sourceId), sequenceNumber: BigInt(s.sequenceNumber), destinationId: BigInt(s.destinationId),
      entityIdLength: s.entityIdLength, sequenceLength: s.sequenceLength, mode: s.mode, crc: s.crc, largeFile: s.largeFile,
    }, options);
    r.restoreClock(s.clock, nowMs);
    r.finishedAll = s.done;
    r.condition = s.condition;
    for (const [start, end] of s.held) r.held.add(start, end);
    r.sum = s.sum;
    r.metadata = s.metadata ? { ...s.metadata, options: s.metadata.options.map((t) => ({ type: t.type, value: fromHex(t.value) })) } : undefined;
    r.eof = s.eof ? { ...s.eof } : undefined;
    r.finished = s.finished ? { ...s.finished } : undefined;
    r.finishedDue = s.finishedDue;
    r.ackTimer = s.timers.ack ?? undefined;
    r.nakTimer = s.timers.nak ?? undefined;
    r.inactivityTimer = s.timers.inactivity === null ? undefined : r.after(2 * r.settings.inactivityMs);
    r.scope = s.scope ?? 0;
    r.asked = s.asked ?? false;
    r.checkTimer = s.timers.check ?? undefined;
    r.ackCount = s.counts.ack;
    r.nakCount = s.counts.nak;
    r.checkCount = s.counts.check;
    // A NAK sequence that was waiting to be sent is made again at once.
    if (r.acknowledged && r.eof && !r.finished && !r.finishedAll && r.nakTimer === undefined) r.nakSequence(0, r.eof.fileSize);
    return r;
  }
}
