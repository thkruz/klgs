// One CFDP entity: hands PDUs to its transactions, limits how many are open, and answers late
// PDUs of transactions that are over (4.7.2).
import { fail, int } from './errors';
import { decodePdu, encodePdu } from './pdu';
import type { Pdu } from './pdu';
import { Receiver } from './receiver';
import type { FileStore, ReceiverOptions, ReceiverSnapshot } from './receiver';
import { Sender } from './sender';
import type { SendRequest } from './sender';
import { transactionKey } from './transaction';
import type { Settings, TransactionEvent, TransactionId } from './transaction';

export interface EntityOptions {
  id: bigint;
  /** Most transactions open at once, sending and receiving together. */
  maxTransactions: number;
  maxFileSize: number;
  maxRanges?: number;
  /** A store for a new incoming transaction. */
  openStore(id: TransactionId): FileStore;
  /** How many finished transactions are remembered, so that late PDUs do not start them again. */
  history?: number;
  settings?: Partial<Settings>;
}

export interface EntityEvent { id: TransactionId; role: 'sender' | 'receiver'; event: TransactionEvent }

export class Entity {
  private readonly senders = new Map<string, Sender>();
  private readonly receivers = new Map<string, Receiver>();
  private readonly ended = new Set<string>();
  private events: EntityEvent[] = [];
  private replies: Uint8Array[] = [];
  private frozenAt: number | undefined;
  private turn = 0;
  /** The sender whose file is going through for the first time. */
  private sending: string | undefined;

  constructor(private readonly options: EntityOptions) {
    int(options.maxTransactions, 'maximum transactions', 100_000, 1);
    int(options.maxFileSize, 'maximum file size', Number.MAX_SAFE_INTEGER);
  }

  get open(): number { return this.senders.size + this.receivers.size; }
  sender(id: TransactionId): Sender | undefined { return this.senders.get(transactionKey(id)); }
  receiver(id: TransactionId): Receiver | undefined { return this.receivers.get(transactionKey(id)); }

  /** True when `nextPdu` has something to give, apart from freeze. */
  get hasOutput(): boolean { return this.replies.length > 0 || this.all().some((t) => t.hasOutput); }

  /** Removes a transaction without a word to the peer, which no longer has it. Its late PDUs start nothing. */
  drop(id: TransactionId): void {
    const key = transactionKey(id);
    if (this.receivers.delete(key)) this.ended.add(`r${key}`);
    if (this.senders.delete(key)) this.ended.add(`s${key}`);
  }

  /** Forgets that a transaction is over, for a peer that uses its number again. */
  forget(id: TransactionId): void {
    this.ended.delete(`r${transactionKey(id)}`);
    this.ended.delete(`s${transactionKey(id)}`);
  }

  /** Starts a transaction from this entity. */
  send(request: Omit<SendRequest, 'sourceId' | 'settings'> & { settings?: Partial<Settings> }, nowMs: number): Sender {
    if (this.open >= this.options.maxTransactions) fail('limit', 'too many open transactions');
    const s = new Sender({ ...request, sourceId: this.options.id, settings: { ...this.options.settings, ...request.settings } });
    const key = s.key;
    if (this.senders.has(key)) fail('field', `transaction ${key} is already open`);
    this.ended.delete(`s${key}`);
    if (this.frozenAt !== undefined) s.freeze(nowMs);
    else s.tick(nowMs);
    this.senders.set(key, s);
    return s;
  }

  /** Takes up an incoming transaction again after a restart. */
  restore(snapshot: ReceiverSnapshot, nowMs: number): Receiver {
    if (this.open >= this.options.maxTransactions) fail('limit', 'too many open transactions');
    const id = { sourceId: BigInt(snapshot.sourceId), sequenceNumber: BigInt(snapshot.sequenceNumber) };
    const r = Receiver.restore(snapshot, this.receiverOptions(id), nowMs);
    // Contact is what it is now, not what it was when the snapshot was taken.
    if (this.frozenAt !== undefined) r.freeze(nowMs);
    else r.thaw(nowMs);
    this.receivers.set(r.key, r);
    return r;
  }

  private receiverOptions(id: TransactionId): ReceiverOptions {
    const { maxFileSize, maxRanges, settings } = this.options;
    return { store: this.options.openStore(id), maxFileSize, maxRanges, settings };
  }

  /** Takes a PDU. Returns false when it was not for any transaction here. Malformed octets throw `CfdpError`. */
  receive(bytes: Uint8Array, nowMs: number): boolean {
    const pdu = decodePdu(bytes);
    const key = transactionKey(pdu);
    const toSender = pdu.direction === 'toSender';
    if ((toSender ? pdu.sourceId : pdu.destinationId) !== this.options.id) return false;
    let t: Sender | Receiver | undefined = toSender ? this.senders.get(key) : this.receivers.get(key);
    if (!t) {
      const over = this.ended.has(`${toSender ? 's' : 'r'}${key}`);
      const starts = pdu.type === 'metadata' || pdu.type === 'fileData' || (pdu.type === 'eof' && pdu.condition === 0);
      if (toSender || over || !starts) {
        this.answer(pdu, over);
        return over;
      }
      // No room: say nothing, so that the sender keeps trying.
      if (this.open >= this.options.maxTransactions) return false;
      t = new Receiver(pdu, this.receiverOptions({ sourceId: pdu.sourceId, sequenceNumber: pdu.sequenceNumber }));
      if (this.frozenAt !== undefined) t.freeze(nowMs);
      else t.tick(nowMs);
      this.receivers.set(key, t);
    }
    t.receive(pdu, nowMs);
    this.reap();
    return true;
  }

  /** The acknowledgment owed for a PDU of a transaction that is not open. */
  private answer(pdu: Pdu, over: boolean): void {
    const directive = pdu.type === 'eof' && pdu.direction === 'toReceiver' ? 'eof'
      : pdu.type === 'finished' && pdu.direction === 'toSender' ? 'finished' : undefined;
    if (!directive || pdu.mode !== 'acknowledged' || this.replies.length >= 16) return;
    if (pdu.type !== 'eof' && pdu.type !== 'finished') return;
    // Terminated when the transaction is still remembered, otherwise undefined (5.2.4).
    this.replies.push(encodePdu({
      ...pdu, type: 'ack', directive, condition: pdu.condition, status: over ? 'terminated' : 'undefined',
      direction: directive === 'eof' ? 'toSender' : 'toReceiver',
    }));
  }

  private all(): (Sender | Receiver)[] { return [...this.senders.values(), ...this.receivers.values()]; }

  private collect(t: Sender | Receiver): void {
    const role = t instanceof Sender ? 'sender' : 'receiver';
    for (const event of t.takeEvents()) this.events.push({ id: t.id, role, event });
  }

  /** Drops transactions that are over and have nothing left to send. */
  private reap(): void {
    for (const t of this.all()) {
      this.collect(t);
      if (!t.done || t.hasOutput) continue;
      (t instanceof Sender ? this.senders : this.receivers).delete(t.key);
      this.ended.add(`${t instanceof Sender ? 's' : 'r'}${t.key}`);
    }
    const keep = this.options.history ?? 64;
    for (const k of this.ended) {
      if (this.ended.size <= keep) break;
      this.ended.delete(k);
    }
  }

  takeEvents(): EntityEvent[] {
    for (const t of this.all()) this.collect(t);
    const out = this.events;
    this.events = [];
    return out;
  }

  tick(nowMs: number): void {
    for (const t of this.all()) t.tick(nowMs);
    this.reap();
  }

  /** One file goes through before the next one starts; a file that cannot go on gives way. */
  private currentFile(): Sender | undefined {
    const held = this.sending === undefined ? undefined : this.senders.get(this.sending);
    if (held?.firstPass) return held;
    const next = [...this.senders.values()].find((s) => s.firstPass);
    this.sending = next?.key;
    return next;
  }

  /**
   * The next PDU of any transaction, taking turns. The data of one file is finished before the next one
   * starts; repeats and directives of the others still get their turn.
   */
  nextPdu(nowMs: number): Uint8Array | undefined {
    if (this.frozenAt !== undefined) return undefined;
    const reply = this.replies.shift();
    if (reply) return reply;
    const list = this.all();
    const current = this.currentFile();
    for (let i = 0; i < list.length; i++) {
      const t = list[(this.turn + i) % list.length]!;
      if (t instanceof Sender && t !== current && t.firstPass) continue;
      const pdu = t.nextPdu(nowMs);
      if (pdu) {
        this.turn = (this.turn + i + 1) % list.length;
        this.reap();
        return pdu;
      }
    }
    this.reap();
    return undefined;
  }

  freeze(nowMs: number): void {
    this.frozenAt = nowMs;
    for (const t of this.all()) t.freeze(nowMs);
  }

  thaw(nowMs: number): void {
    this.frozenAt = undefined;
    for (const t of this.all()) t.thaw(nowMs);
  }
}
