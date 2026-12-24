// What a sending and a receiving transaction share: the clock, freeze (4.12), suspend (4.11.2.4),
// fault handlers (4.8) and events. Nothing here does I/O or starts a timer of its own.
import { fail } from './errors';
import { Condition, decodePdu, encodePdu } from './pdu';
import type { AckStatus, ConditionCode, DeliveryCode, FileStatus, Header, Mode, Pdu, PduBody, Tlv } from './pdu';

export type FaultHandler = 'cancel' | 'suspend' | 'ignore' | 'abandon';

/**
 * The settings of table 8-1 and 8-2 that this library uses. Times are time in contact, not suspended.
 *
 * A timer starts when `nextPdu` hands a PDU out, not when it leaves the antenna. With a link of R bits/s,
 * a round trip light time T, B octets the caller queues ahead of the link, N open transactions and PDUs of
 * at most P octets (`segmentSize` plus header, or `maxPduSize`), take for each direction:
 *   wait = (B + N * P) * 8 / R
 * `ackTimeoutMs` must be more than T + wait up + wait down + the time the peer takes to answer.
 * `nakTimeoutMs` must be more than that plus M * 8 / R of the data direction, where M is the octets one NAK
 * sequence can ask for; a shorter time asks again for data that is on its way.
 * `inactivityMs` must be more than the longest of these, and should be the same at both ends.
 */
export interface Settings {
  /** Time to wait for an ACK before the PDU is sent again, and how often it is sent again. */
  ackTimeoutMs: number;
  ackLimit: number;
  /** Time between NAK sequences, and how many may pass without new data. */
  nakTimeoutMs: number;
  nakLimit: number;
  inactivityMs: number;
  /**
   * More time for `ackTimeoutMs` and `nakTimeoutMs`, asked for when such a timer starts: for a link whose rate or length
   * changes. `octets`: the file data that the peer still has to send, 0 for an ACK.
   */
  extraDelayMs?: (octets: number) => number;
  /** Class 1: wait for late data, or for a Finished PDU when closure was asked for. */
  checkTimeoutMs: number;
  checkLimit: number;
  /** Most file octets in one File Data PDU. */
  segmentSize: number;
  /** Most octets in one NAK PDU. A longer list goes in several. */
  maxPduSize: number;
  /**
   * The file status reported for a cancelled reception that is not a filestore rejection. The library
   * deletes nothing: with `discarded`, throwing the incomplete data away is the caller's job.
   */
  cancelledFileStatus: 'discarded' | 'retained';
  faultHandlers: Partial<Record<ConditionCode, FaultHandler>>;
}

export const DEFAULT_SETTINGS: Settings = {
  ackTimeoutMs: 5000, ackLimit: 5, nakTimeoutMs: 10_000, nakLimit: 5, inactivityMs: 600_000,
  checkTimeoutMs: 10_000, checkLimit: 5, segmentSize: 1024, maxPduSize: 1100,
  cancelledFileStatus: 'discarded', faultHandlers: {},
};

export type TransactionEvent =
  | { type: 'metadata'; fileSize: number; sourceName: string; destinationName: string; options: Tlv[] }
  | { type: 'segment'; offset: number; length: number }
  | { type: 'eof'; condition: ConditionCode; fileSize: number }
  | { type: 'finished'; condition: ConditionCode; delivery: DeliveryCode; fileStatus: FileStatus }
  | { type: 'fault'; condition: ConditionCode; handler: FaultHandler }
  | { type: 'suspended'; condition: ConditionCode }
  | { type: 'resumed' }
  | { type: 'abandoned'; condition: ConditionCode }
  | { type: 'keepAlive'; progress: number };

export interface TransactionId { sourceId: bigint; sequenceNumber: bigint }
export const transactionKey = (id: TransactionId): string => `${id.sourceId}:${id.sequenceNumber}`;

export interface Report {
  state: 'active' | 'done';
  condition: ConditionCode;
  /** Octets sent (sender) or held (receiver). */
  progress: number;
  fileSize: number | undefined;
  suspended: boolean;
  frozen: boolean;
}

/** Time that counts for timers. It stands still while frozen or suspended. */
export interface ClockState { active: number; frozen: boolean; suspended: boolean }

export type Identity = Pick<Header, 'sourceId' | 'sequenceNumber' | 'destinationId' | 'entityIdLength' | 'sequenceLength' | 'mode' | 'crc' | 'largeFile'>;

export abstract class Transaction {
  protected readonly settings: Settings;
  protected active = 0;
  private last: number | undefined;
  protected frozen = false;
  protected suspended = false;
  protected finishedAll = false;
  protected condition: ConditionCode = Condition.noError;
  private events: TransactionEvent[] = [];

  protected constructor(protected readonly identity: Identity, settings: Partial<Settings> | undefined) {
    this.settings = { ...DEFAULT_SETTINGS, ...settings };
    if (this.settings.segmentSize < 1 || this.settings.segmentSize > 65000) fail('field', 'segment size must be from 1 to 65000');
    if (this.settings.maxPduSize < 64) fail('field', 'maximum PDU size must be at least 64');
  }

  get id(): TransactionId { return { sourceId: this.identity.sourceId, sequenceNumber: this.identity.sequenceNumber }; }
  get key(): string { return transactionKey(this.identity); }
  get mode(): Mode { return this.identity.mode; }
  get done(): boolean { return this.finishedAll; }
  protected get acknowledged(): boolean { return this.identity.mode === 'acknowledged'; }

  /** The events since the last call. */
  takeEvents(): TransactionEvent[] {
    const out = this.events;
    this.events = [];
    return out;
  }

  protected emit(e: TransactionEvent): void { this.events.push(e); }

  /** Moves the clock to `nowMs`. Every public method that depends on time calls it first. */
  protected advance(nowMs: number): void {
    if (!Number.isFinite(nowMs)) fail('field', 'time must be a number');
    if (this.last !== undefined && !this.frozen && !this.suspended) this.active += Math.max(0, nowMs - this.last);
    this.last = nowMs;
  }

  protected restoreClock(state: ClockState, nowMs: number): void {
    this.active = state.active;
    this.frozen = state.frozen;
    this.suspended = state.suspended;
    this.last = nowMs;
  }

  /** True when a deadline in active time has passed. */
  protected due(deadline: number | undefined): boolean { return deadline !== undefined && this.active >= deadline; }
  protected after(ms: number): number { return this.active + ms; }
  protected extra(octets = 0): number { return this.settings.extraDelayMs?.(octets) ?? 0; }

  /** Loss of contact (4.12): nothing is sent and no timer runs. */
  freeze(nowMs: number): void { this.advance(nowMs); this.frozen = true; }
  thaw(nowMs: number): void { this.advance(nowMs); this.frozen = false; }

  suspend(nowMs: number, condition: ConditionCode = Condition.suspendReceived): void {
    this.advance(nowMs);
    // A class 1 receiver cannot be suspended (4.11.2.5.2).
    if (this.finishedAll || this.suspended || !this.maySuspend()) return;
    this.suspended = true;
    this.emit({ type: 'suspended', condition });
  }

  resume(nowMs: number): void {
    this.advance(nowMs);
    if (!this.suspended) return;
    this.suspended = false;
    this.emit({ type: 'resumed' });
  }

  cancel(nowMs: number): void {
    this.advance(nowMs);
    if (!this.finishedAll && !this.cancelling()) this.startCancel(Condition.cancelReceived);
  }

  protected abandon(condition: ConditionCode): void {
    this.condition = condition;
    this.finishedAll = true;
    this.suspended = false;
    this.clearOutput();
    this.emit({ type: 'abandoned', condition });
  }

  /** Declares a fault. Returns true when the procedure goes on as if nothing happened. */
  protected fault(condition: ConditionCode, nowMs: number): boolean {
    const fallback: FaultHandler = condition === Condition.unsupportedChecksumType ? 'ignore' : 'cancel';
    const handler = this.settings.faultHandlers[condition] ?? fallback;
    this.emit({ type: 'fault', condition, handler });
    // A fault while a cancellation is being passed on abandons the transaction (4.11.2).
    if (this.cancelling()) { this.abandon(condition); return false; }
    if (handler === 'ignore') return true;
    if (handler === 'abandon') this.abandon(condition);
    else if (handler === 'cancel') this.startCancel(condition);
    else { this.suspend(nowMs, condition); return true; }
    return false;
  }

  /** `now` is the only time a caller needs to give: timers are checked here. */
  tick(nowMs: number): void {
    this.advance(nowMs);
    if (!this.finishedAll && !this.frozen && !this.suspended) this.checkTimers(nowMs);
  }

  /** Takes a PDU, as octets or decoded. Octets that are not a PDU throw `CfdpError`. */
  receive(pdu: Pdu | Uint8Array, nowMs: number): void {
    this.advance(nowMs);
    const p = pdu instanceof Uint8Array ? decodePdu(pdu) : pdu;
    const i = this.identity;
    if (p.sourceId !== i.sourceId || p.sequenceNumber !== i.sequenceNumber || p.destinationId !== i.destinationId || p.mode !== i.mode) return;
    this.handle(p, nowMs);
  }

  /** The next PDU to put on the link, or undefined. The caller sets the pace. */
  nextPdu(nowMs: number): Uint8Array | undefined {
    this.advance(nowMs);
    if (this.frozen) return undefined;
    const body = this.produce(nowMs);
    return body && this.encode(body);
  }

  protected encode(body: PduBody): Uint8Array {
    const toSender = body.type === 'finished' || body.type === 'nak' || body.type === 'keepAlive' || (body.type === 'ack' && body.directive === 'eof');
    return encodePdu({ ...this.identity, ...body, direction: toSender ? 'toSender' : 'toReceiver', segmentationControl: false });
  }

  protected ackStatus(): AckStatus { return this.finishedAll ? 'terminated' : 'active'; }

  abstract report(): Report;
  abstract get hasOutput(): boolean;
  protected abstract handle(pdu: Pdu, nowMs: number): void;
  protected abstract produce(nowMs: number): PduBody | undefined;
  protected abstract checkTimers(nowMs: number): void;
  protected abstract startCancel(condition: ConditionCode): void;
  protected abstract cancelling(): boolean;
  protected abstract clearOutput(): void;
  protected maySuspend(): boolean { return true; }
}
