// Pictures by CFDP (protocol/PROTOCOL.md): one CFDP entity per target, its file octets and state in the session
// folder, and the list of transfers for the consoles. ground.ts wires it; nothing here reads the radio or sockets.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from '@klgs/host/fs';
import { join } from '@klgs/host/path';
import { Condition, Entity, RangeSet, decodePdu, messagesToUser, transactionKey } from '@klgs/file-delivery';
import type { EntityEvent, Pdu, Receiver, ReceiverSnapshot, TransactionId } from '@klgs/file-delivery';
import type { ConsolePosition, FileAction, FileTransfer, ImageInfo, Role } from '@klgs/mission/api';

export const GROUND_ENTITY = 1n;
/** More than the craft runs at once (4), for those that still wait for their last acknowledgment. */
const MAX_OPEN = 8;
const MAX_PICTURE = 4 * 1024 * 1024;
const SEGMENT = 1024;
const ENDED_SHOWN = 10;
/** Automatic requests for one picture after the craft lost its transaction. */
export const MAX_RETRIES = 2;
const INACTIVITY_MS = 600_000;
/** How long a picture that can not be written is tried again, and how often. */
const STORE_LIMIT_MS = 60_000;
const STORE_RETRY_MS = 5000;
/** Contact time for the answer to an automatic request, and the pause before asking again. */
const ANSWER_MS = 60_000;
const ASK_AGAIN_MS = 30_000;
/** A NAK PDU fits one TC frame with its headers and security. */
const SETTINGS = { ackTimeoutMs: 5000, nakTimeoutMs: 10_000, inactivityMs: INACTIVITY_MS, maxPduSize: 900 };

export type FileTarget = 'sim' | 'phone';
const TARGETS: FileTarget[] = ['sim', 'phone'];
export type SentBy = FileTransfer['sentBy'];

export interface ArrivedPicture { imageId: number; data: Uint8Array; crc32: number; capturedUtcMs: number | null; capturedMissionMs: number | null }
export interface PictureFilesHost {
  /** Folder of the session. */
  dir: string;
  now(): number;
  clock(): number;
  event(kind: string, target: FileTarget, detail: unknown): void;
  /** The craft of this connection sends files and the station is in contact with it. */
  contact(target: FileTarget): boolean;
  /** What the craft may take beyond the usual time to send this many octets of a picture. */
  dataDelayMs?(target: FileTarget, octets: number): number;
  /** Whether the uplink has room for one PDU now, without a command waiting behind it. */
  canSend(target: FileTarget): boolean;
  send(target: FileTarget, pdu: Uint8Array): void;
  /** A complete picture: check it against what is known about it and keep it. Returns why it is not good, or null. */
  store(target: FileTarget, picture: ArrivedPicture): { computed: number; problem: string | null };
  /** GET_IMAGE again. 'wait' asks again later. */
  request(target: FileTarget, imageId: number): 'sent' | 'wait' | 'drop';
}

interface Kept extends FileTransfer {
  source: number;
  crc32: number | null;
  computed: number | null;
  capturedUtcMs: number | null;
  capturedMissionMs: number | null;
  detail: string;
  retries: number;
  /** Time in contact without any PDU, before the first one. */
  silentMs: number;
  /** Asked before the first PDU was here. */
  cancelAsked: boolean;
  suspendAsked: boolean;
  /** All the data are here, the picture is not written yet: Finished waits. */
  unstored?: boolean;
}
/** A picture to ask for: not before the receiver `after` has closed, nor before `delayMs` of contact. */
interface Want { imageId: number; sentBy: SentBy; retries: number; after?: { source: number; transaction: number }; delayMs?: number }
interface Saved { version: 1; boot: number | null; transfers: Kept[]; receivers: ReceiverSnapshot[]; wanted: Want[] }

const conditionName = (c: number) => Object.entries(Condition).find(([, v]) => v === c)?.[0] ?? `condition ${c}`;
const hex32 = (v: number) => v.toString(16).padStart(8, '0');

/** The Metadata message to user: ASCII KLIM, u64 real time and u64 mission time of the capture, u32 CRC-32. */
export function readKlim(value: Uint8Array): { utcMs: number | null; missionMs: number | null; crc32: number } | null {
  if (value.length !== 24 || String.fromCharCode(...value.subarray(0, 4)) !== 'KLIM') return null;
  const v = new DataView(value.buffer, value.byteOffset, value.byteLength);
  // A time that no Date can hold is no time.
  const time = (offset: number) => { const t = Number(v.getBigUint64(offset)); return t <= 8.64e15 ? t : null; };
  return { utcMs: time(4), missionMs: time(12), crc32: v.getUint32(20) };
}
const imageOfName = (name: string): number | null => {
  const m = /^images\/([1-9][0-9]{0,4})\.jpg$/.exec(name);
  return m && Number(m[1]) <= 65535 ? Number(m[1]) : null;
};

class TargetFiles {
  private entity!: Entity;
  private kept: Kept[] = [];
  private wanted: Want[] = [];
  /** Requests that went out and have no answer yet. */
  private asked = new Map<number, Want & { waitedMs: number }>();
  /** The `.part` files that are open. */
  private readonly files = new Map<number, number>();
  /** When the writing of a picture failed first, and when to try it again. */
  private readonly storing = new Map<number, { since: number; next: number }>();
  /** Transactions of an earlier run of the server that are over: their late PDUs start nothing. */
  private old = new Set<string>();
  private boot: number | null = null;
  private frozen = true;
  private restoring = false;
  private dirty = false;
  private saveFailed = false;
  private readonly unsynced = new Set<number>();
  private readonly pduClock = new Map<number, number>();
  private tickedAt: number | undefined;
  private readonly folder: string;

  constructor(private readonly host: PictureFilesHost, private readonly target: FileTarget) {
    this.folder = join(host.dir, 'files', target);
    this.newEntity();
    this.load();
  }

  private newEntity() {
    this.closeParts();
    this.entity = new Entity({ id: GROUND_ENTITY, maxTransactions: MAX_OPEN, maxFileSize: MAX_PICTURE, maxRanges: 512, settings: { ...SETTINGS, extraDelayMs: (octets) => this.host.dataDelayMs?.(this.target, octets) ?? 0 }, openStore: (id) => this.openStore(id) });
    if (this.frozen) this.entity.freeze(this.host.clock());
  }

  private part(transaction: number) { return join(this.folder, `${transaction}.part`); }
  private stateFile() { return join(this.folder, 'state.json'); }

  private openStore(id: TransactionId) {
    const transaction = Number(id.sequenceNumber), path = this.part(transaction);
    mkdirSync(this.folder, { recursive: true });
    this.closePart(transaction);
    if (!this.restoring || !existsSync(path)) writeFileSync(path, new Uint8Array(0));
    return {
      write: (offset: number, data: Uint8Array) => {
        let fd = this.files.get(transaction);
        if (fd === undefined) this.files.set(transaction, fd = openSync(path, 'r+'));
        try { for (let done = 0; done < data.length;) done += writeSync(fd, data, done, data.length - done, offset + done); }
        catch (e) { this.closePart(transaction); throw e; }
        this.unsynced.add(transaction);
      },
    };
  }

  private closePart(transaction: number) {
    const fd = this.files.get(transaction);
    if (fd === undefined) return;
    this.files.delete(transaction);
    closeSync(fd);
  }
  private closeParts() { for (const transaction of [...this.files.keys()]) this.closePart(transaction); }

  private load() {
    if (!existsSync(this.stateFile())) return;
    let saved: Saved;
    try {
      saved = JSON.parse(readFileSync(this.stateFile(), 'utf8')) as Saved;
      if (saved.version !== 1) throw new Error('unknown version');
    } catch (e) { this.host.event('file_state_lost', this.target, { reason: (e as Error).message }); return; }
    this.kept = saved.transfers; this.wanted = saved.wanted; this.boot = saved.boot;
    this.restoring = true;
    for (const snapshot of saved.receivers) {
      try {
        const r = this.entity.restore(snapshot, this.host.clock());
        if (this.find(Number(snapshot.sequenceNumber))?.unstored) r.hold();
      }
      catch (e) {
        const k = this.find(Number(snapshot.sequenceNumber));
        if (k) this.end(k, 'failed', null, `its state could not be read: ${(e as Error).message}`);
      }
    }
    this.restoring = false;
    // A cancel that no PDU has met yet still waits for the first one.
    for (const k of this.kept) if (k.endedAtMs !== null && !this.receiver(k) && !(k.cancelAsked && k.lastPduAtMs === null)) this.old.add(transactionKey(idOf(k)));
  }

  /** The order matters: the octets are on the disk before the state that names them. */
  private save(): boolean {
    if (!this.dirty) return true;
    // Nothing was ever transferred: no folder.
    if (!this.kept.length && !this.wanted.length && !this.asked.size && !existsSync(this.stateFile())) return true;
    try {
      mkdirSync(this.folder, { recursive: true });
      for (const transaction of this.unsynced) {
        const fd = this.files.get(transaction);
        if (fd === undefined) sync(this.part(transaction)); else fsyncSync(fd);
      }
      this.unsynced.clear();
      const receivers = this.kept.flatMap((k) => this.receiver(k)?.snapshot() ?? []);
      // A request without an answer counts as one more attempt after a restart of the server.
      const again = [...this.asked.values()].filter((w) => w.retries < MAX_RETRIES).map(({ imageId, sentBy, retries }) => ({ imageId, sentBy, retries: retries + 1 }));
      const saved: Saved = { version: 1, boot: this.boot, transfers: this.kept, receivers, wanted: [...this.wanted, ...again] };
      const tmp = `${this.stateFile()}.tmp`;
      writeFileSync(tmp, JSON.stringify(saved));
      sync(tmp);
      renameSync(tmp, this.stateFile());
      for (const transaction of [...this.files.keys()]) { const k = this.find(transaction); if (!k || !this.receiver(k)) this.closePart(transaction); }
      for (const k of this.kept) if (k.endedAtMs !== null && !this.receiver(k)) rmSync(this.part(k.transaction), { force: true });
      this.dirty = false;
      if (this.saveFailed) { this.saveFailed = false; this.host.event('file_save_restored', this.target, {}); }
      return true;
    } catch (e) {
      if (!this.saveFailed) { this.saveFailed = true; this.host.event('file_save_failed', this.target, { code: (e as NodeJS.ErrnoException).code ?? 'unknown' }); }
      return false;
    }
  }

  close() { this.save(); this.closeParts(); }

  private find(transaction: number) { return this.kept.find((k) => k.transaction === transaction); }
  private receiver(k: Kept): Receiver | undefined { return this.entity.receiver(idOf(k)); }

  private add(source: number, transaction: number): Kept {
    const k: Kept = {
      transaction, imageId: null, name: null, state: 'requested', sentBy: null, size: null, received: 0, gaps: [], nakCount: 0,
      startedAtMs: this.host.now(), lastPduAtMs: null, frozen: this.frozen, suspended: false, condition: null, endedAtMs: null,
      source, crc32: null, computed: null, capturedUtcMs: null, capturedMissionMs: null, detail: 'no data yet', retries: 0, silentMs: 0, cancelAsked: false, suspendAsked: false,
    };
    this.kept = this.kept.filter((x) => x.transaction !== transaction);
    this.kept.push(k);
    // Running ones stay, and of the ended ones the last few, and any that still waits for an acknowledgment.
    const ended = this.kept.filter((x) => x.endedAtMs !== null && !this.receiver(x)).sort((a, b) => a.endedAtMs! - b.endedAtMs!);
    const drop = new Set(ended.slice(0, Math.max(0, ended.length - ENDED_SHOWN)));
    this.kept = this.kept.filter((x) => !drop.has(x));
    this.dirty = true;
    return k;
  }

  private identify(k: Kept, imageId: number) {
    k.imageId = imageId; k.name = `images/${imageId}.jpg`;
    // An answer can come after the wait for it: then the repeat that waits is not needed.
    const want = this.asked.get(imageId) ?? this.wanted.find((w) => w.imageId === imageId);
    if (want) { k.sentBy = want.sentBy; k.retries = want.retries; this.asked.delete(imageId); }
    this.wanted = this.wanted.filter((w) => w.imageId !== imageId);
  }

  /** [logged]: the store has told of the bad picture already. */
  private end(k: Kept, state: FileTransfer['state'], condition: string | null, detail: string, logged = false) {
    if (k.endedAtMs !== null) return;
    k.state = state; k.condition = condition; k.detail = detail; k.endedAtMs = this.host.now(); k.suspended = false; k.frozen = false; k.unstored = false;
    this.storing.delete(k.transaction);
    this.dirty = true;
    this.host.event('file_transfer_ended', this.target, { transaction: k.transaction, imageId: k.imageId, state, condition, detail, received: k.received, size: k.size });
    if (state !== 'complete' && k.imageId !== null && !logged) this.host.event('image_bad', this.target, { imageId: k.imageId, detail });
  }

  /** The craft no longer has the transaction: ask for the picture again, a few times at most. */
  private lost(k: Kept, condition: string, detail: string) {
    this.end(k, 'failed', condition, detail);
    if (k.imageId === null || k.retries >= MAX_RETRIES || this.wanted.some((w) => w.imageId === k.imageId)) return;
    this.wanted.push({ imageId: k.imageId, sentBy: k.sentBy, retries: k.retries + 1 });
    this.dirty = true;
  }

  // ---------- what comes from outside ----------

  /** One PDU out of a frame that passed link security. Returns why it was not taken, or null. */
  receive(scid: number, bytes: Uint8Array): string | null {
    let pdu: Pdu;
    try { pdu = decodePdu(bytes); } catch (e) { return (e as Error).message; }
    if (pdu.direction !== 'toReceiver' || pdu.sourceId !== BigInt(scid) || pdu.destinationId !== GROUND_ENTITY) return 'not for the ground from this spacecraft';
    if (pdu.mode !== 'acknowledged' || pdu.crc || pdu.largeFile || pdu.entityIdLength !== 2 || pdu.sequenceLength !== 4) return 'not the kind of PDU that was agreed';
    if (this.old.has(transactionKey(pdu)) && !this.entity.receiver(pdu)) return null;
    const transaction = Number(pdu.sequenceNumber);
    const known = this.entity.receiver(pdu);
    this.entity.receive(bytes, this.host.clock());
    const r = this.entity.receiver(pdu);
    if (!known && r) {
      // A new transaction; the answer to GET_IMAGE may have named it already.
      const k = this.find(transaction) ?? this.add(scid, transaction);
      // Canceled before this, its first PDU: the entry stays and the craft hears the cancel now.
      const late = k.cancelAsked && k.lastPduAtMs === null;
      const now = k.endedAtMs !== null && !late ? this.add(scid, transaction) : k;
      if (now.suspendAsked && !late) r.suspend(this.host.clock());
      if (now.cancelAsked) r.cancel(this.host.clock());
    }
    const k = this.find(transaction);
    if (k && (known || r)) {
      k.lastPduAtMs = this.host.now(); this.pduClock.set(transaction, this.host.clock());
      if (k.state === 'requested') { k.state = 'receiving'; k.detail = ''; }
    }
    this.events();
    this.dirty = true;
    return null;
  }

  private events() {
    for (const e of this.entity.takeEvents()) this.apply(e);
    for (const k of this.kept) { this.measure(k); this.settle(k); }
  }

  /** Writes a picture whose data are all here, and only then lets Finished go. Waits while the transfer is suspended. */
  private settle(k: Kept) {
    if (!k.unstored || k.endedAtMs !== null) return;
    const r = this.receiver(k), now = this.host.clock(), failed = this.storing.get(k.transaction);
    if (r?.report().suspended || (failed && now < failed.next)) return;
    try {
      const data = new Uint8Array(readFileSync(this.part(k.transaction)));
      const { computed, problem } = this.host.store(this.target, { imageId: k.imageId!, data, crc32: k.crc32!, capturedUtcMs: k.capturedUtcMs, capturedMissionMs: k.capturedMissionMs });
      k.computed = computed; k.received = data.length; k.size = data.length; k.gaps = [];
      r?.release();
      this.end(k, problem ? 'bad' : 'complete', null, problem ?? 'length and CRC-32 verified', true);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? (e as Error).message, since = failed?.since ?? now;
      if (!failed) this.host.event('file_store_failed', this.target, { transaction: k.transaction, imageId: k.imageId, code });
      this.storing.set(k.transaction, { since, next: now + STORE_RETRY_MS });
      this.dirty = true;
      if (now - since < STORE_LIMIT_MS) return;
      r?.reject(now, Condition.filestoreRejection);
      this.end(k, 'failed', conditionName(Condition.filestoreRejection), `the picture could not be written: ${code}`);
    }
  }

  private measure(k: Kept) {
    const r = this.receiver(k);
    if (!r || k.endedAtMs !== null) return;
    const report = r.report();
    k.received = report.progress; k.size = report.fileSize ?? null; k.suspended = report.suspended;
    const held = new RangeSet();
    for (const x of r.ranges) held.add(x.start, x.end);
    k.gaps = held.gaps(0, k.size ?? held.end, 32).map((g) => [g.start, g.end]);
  }

  private apply({ id, event }: EntityEvent) {
    const k = this.find(Number(id.sequenceNumber));
    if (!k || k.endedAtMs !== null || k.unstored) return;
    if (event.type === 'metadata') {
      const imageId = imageOfName(event.destinationName);
      if (imageId === null) { this.end(k, 'failed', null, 'the file is not a picture'); this.entity.receiver(id)?.cancel(this.host.clock()); return; }
      this.identify(k, imageId);
      for (const value of messagesToUser(event.options)) {
        const klim = readKlim(value);
        if (klim) { k.crc32 = klim.crc32; k.capturedUtcMs = klim.utcMs; k.capturedMissionMs = klim.missionMs; }
      }
    } else if (event.type === 'fault' && event.condition === Condition.inactivity) {
      this.measure(k);
      this.lost(k, conditionName(event.condition), 'nothing came from the spacecraft for 10 minutes of contact');
    } else if (event.type === 'finished' || event.type === 'abandoned') {
      this.measure(k);
      if (event.type === 'finished' && event.condition === Condition.noError && event.delivery === 'complete') {
        if (k.imageId === null || k.crc32 === null) this.end(k, 'bad', null, 'no CRC-32 came with the picture');
        else { k.unstored = true; this.entity.receiver(id)?.hold(); this.dirty = true; }
      }
      else this.end(k, event.condition === Condition.cancelReceived ? 'canceled' : 'failed', conditionName(event.condition), `file transfer ended: ${conditionName(event.condition)}`);
    }
  }

  /** The answer to GET_IMAGE named the transaction. [askedAtMs] is when the command was given. */
  answered(scid: number, imageId: number, transaction: number, sentBy: SentBy, askedAtMs: number) {
    let k = this.find(transaction);
    const id = idOf({ source: scid, transaction });
    // A craft that lost its storage counts from 1 again.
    const reused = !!k && k.imageId !== null && k.imageId !== imageId;
    if (k && k.endedAtMs === null && reused) {
      this.end(k, 'failed', 'numberReused', 'the spacecraft gave the number of this transfer to another picture');
      this.entity.drop(id);
      k = undefined;
    } else if (k && k.endedAtMs !== null && askedAtMs >= k.endedAtMs) {
      if (this.entity.receiver(id) && !reused) {
        // This end still runs the old transaction, so the craft may too: the answer names that one.
        const retried = this.asked.get(imageId);
        this.asked.delete(imageId);
        if (k.state !== 'complete' && k.state !== 'bad' && !this.wanted.some((w) => w.imageId === imageId)) {
          this.wanted.push({ imageId, sentBy: retried?.sentBy ?? sentBy, retries: retried?.retries ?? 0, after: { source: scid, transaction } });
        }
        this.dirty = true;
        return;
      }
      this.entity.drop(id);
      k = undefined;
    }
    if (!k) {
      this.old.delete(transactionKey(id));
      this.entity.forget(id);
      k = this.add(scid, transaction);
    }
    const retried = this.asked.get(imageId);
    if (k.imageId === null) this.identify(k, imageId);
    this.asked.delete(imageId);
    k.sentBy ??= retried?.sentBy ?? sentBy;
    this.dirty = true;
  }

  /** The craft turned an automatic request away. */
  rejected(imageId: number) { this.unanswered(imageId); }

  private unanswered(imageId: number) {
    const want = this.asked.get(imageId);
    if (!want) return;
    this.asked.delete(imageId);
    this.dirty = true;
    if (want.retries < MAX_RETRIES) this.wanted.push({ imageId, sentBy: want.sentBy, retries: want.retries + 1, delayMs: ASK_AGAIN_MS });
    else this.host.event('file_request_dropped', this.target, { imageId });
  }

  /** The craft of a new connection does not send files: nothing that runs can go on. */
  noFiles() {
    for (const k of this.kept) {
      // A picture whose data are all here is still written.
      if (!k.unstored) this.end(k, 'failed', 'filesNotOffered', 'the spacecraft no longer sends files');
      this.entity.drop(idOf(k));
    }
    if (this.wanted.length || this.asked.size) this.dirty = true;
    this.wanted = [];
    this.asked.clear();
  }

  /** A person asks for the picture: the automatic attempts count anew. */
  personAsked(imageId: number) {
    this.wanted = this.wanted.filter((w) => w.imageId !== imageId);
    this.asked.delete(imageId);
    for (const k of this.kept) if (k.imageId === imageId) k.retries = 0;
    this.dirty = true;
  }
  /** The picture comes as chunks now: what the files said about it is over. */
  forgetImage(imageId: number) {
    for (const k of this.kept) if (k.imageId === imageId && k.endedAtMs !== null) k.imageId = null;
    this.dirty = true;
  }

  /** Every live housekeeping: a new boot means that the craft forgot its transactions. */
  booted(bootCount: number) {
    if (this.boot === bootCount) return;
    const before = this.boot;
    this.boot = bootCount;
    this.dirty = true;
    if (before === null) return;
    for (const k of this.kept) {
      this.measure(k);
      // A picture whose data are all here is still written.
      if (!k.unstored && k.endedAtMs === null) this.lost(k, 'spacecraftRestarted', 'the spacecraft restarted');
      this.entity.drop(idOf(k));
    }
    this.events();
  }

  /** A craft with another entity number: the transactions of the one before can not go on. */
  craft(scid: number) {
    if (!this.kept.some((k) => k.source !== scid && (k.endedAtMs === null || this.receiver(k)))) return;
    for (const k of this.kept) if (k.source !== scid) this.end(k, 'failed', null, 'another spacecraft took the link');
    this.newEntity();
  }

  act(transaction: number, action: FileAction): { refused: string } | { progress: number; size: number | null; state: string } {
    const k = this.find(transaction);
    if (!k || (action !== 'report' && k.endedAtMs !== null)) return { refused: 'no file transfer with that number is running' };
    const r = this.receiver(k), now = this.host.clock();
    if (action === 'cancel' && k.unstored) {
      r?.reject(now, Condition.cancelReceived);
      this.end(k, 'canceled', 'cancelReceived', 'canceled before the picture was written');
    } else if (action === 'suspend') { k.suspendAsked = true; k.suspended = true; r?.suspend(now); }
    else if (action === 'resume') { k.suspendAsked = false; k.suspended = false; r?.resume(now); }
    else if (action === 'cancel') {
      k.cancelAsked = true;
      this.wanted = this.wanted.filter((w) => w.imageId !== k.imageId);
      r?.cancel(now);
      // Without a PDU yet there is no transaction to tell the craft about; the first one is answered with the cancel.
      if (!r) this.end(k, 'canceled', 'cancelReceived', 'canceled before any data came');
    }
    this.events();
    this.dirty = true;
    return { progress: k.received, size: k.size, state: k.state };
  }

  tick() {
    const now = this.host.clock(), contact = this.host.contact(this.target);
    const passed = this.tickedAt === undefined || this.frozen ? 0 : now - this.tickedAt;
    this.tickedAt = now;
    if (contact === this.frozen) {
      this.frozen = !contact;
      if (contact) this.entity.thaw(now); else this.entity.freeze(now);
      for (const k of this.kept) if (k.endedAtMs === null) k.frozen = this.frozen;
      this.dirty = true;
    }
    this.entity.tick(now);
    this.events();
    for (const k of this.kept) {
      if (k.endedAtMs !== null || k.suspended || k.unstored || this.receiver(k)) continue;
      if ((k.silentMs += passed) >= INACTIVITY_MS) this.lost(k, 'inactivity', 'nothing came from the spacecraft for 10 minutes of contact');
    }
    for (const [imageId, want] of this.asked) if ((want.waitedMs += passed) >= ANSWER_MS + (this.host.dataDelayMs?.(this.target, 0) ?? 0)) this.unanswered(imageId);
    for (const want of this.wanted) if (want.delayMs) want.delayMs = Math.max(0, want.delayMs - passed);
    // What waits to go up goes before a request is made.
    if (!this.sendNext(now) && contact && !this.entity.hasOutput) this.askAgain();
  }

  private askAgain() {
    const i = this.wanted.findIndex((w) => !w.delayMs && !(w.after && this.entity.receiver(idOf(w.after))));
    const want = this.wanted[i];
    if (!want) return;
    // Noted before the command goes: its answer may come while it does.
    this.asked.set(want.imageId, { imageId: want.imageId, sentBy: want.sentBy, retries: want.retries, waitedMs: 0 });
    const outcome = this.host.request(this.target, want.imageId);
    if (outcome !== 'sent') this.asked.delete(want.imageId);
    if (outcome === 'wait') return;
    this.wanted.splice(this.wanted.indexOf(want), 1); this.dirty = true;
    this.save();
  }

  private sendNext(now: number): boolean {
    // Nothing is acknowledged that the disk does not know.
    if (!this.save() || this.frozen || !this.host.canSend(this.target)) return false;
    const bytes = this.entity.nextPdu(now);
    if (!bytes) return false;
    const pdu = decodePdu(bytes);
    const k = this.find(Number(pdu.sequenceNumber));
    if (k && pdu.type === 'nak') { k.nakCount++; this.dirty = true; }
    this.host.send(this.target, bytes);
    // An acknowledgment of Finished, or the last answer, can end a transaction.
    this.events();
    return true;
  }

  transfers(): FileTransfer[] {
    return this.kept.map((k) => ({
      transaction: k.transaction, imageId: k.imageId, name: k.name, state: k.state, sentBy: k.sentBy, size: k.size, received: k.received, gaps: k.gaps,
      nakCount: k.nakCount, startedAtMs: k.startedAtMs, lastPduAtMs: k.lastPduAtMs, frozen: k.frozen, suspended: k.suspended, condition: k.condition, endedAtMs: k.endedAtMs,
    }));
  }

  /** What the list of pictures of a console says about those that came, or come, by file; the newest transfer of each. */
  images(listed: (imageId: number) => number | null): ImageInfo[] {
    const out = new Map<number, ImageInfo>();
    for (const k of this.kept) {
      if (k.imageId === null) continue;
      const status: ImageInfo['status'] = k.state === 'complete' ? 'ok' : k.state === 'bad' ? 'bad' : k.endedAtMs === null ? 'receiving' : 'incomplete';
      const total = Math.ceil((k.size ?? 0) / SEGMENT);
      out.set(k.imageId, {
        imageId: k.imageId, status, chunksHave: k.state === 'complete' ? total : Math.floor(k.received / SEGMENT), chunksTotal: total, length: k.size ?? 0,
        crc32Hex: hex32(k.crc32 ?? 0), computedCrc32Hex: k.computed === null ? null : hex32(k.computed), capturedUtcMs: listed(k.imageId) ?? k.capturedUtcMs,
        url: status === 'ok' ? `/api/image/${this.target}/${k.imageId}/${hex32(k.crc32!)}` : null, detail: k.detail,
      });
    }
    return [...out.values()];
  }

  progressAt(imageId: number, time: 'wall' | 'clock'): number | null {
    const k = this.kept.findLast((x) => x.imageId === imageId);
    if (!k) return null;
    return (time === 'wall' ? k.lastPduAtMs : this.pduClock.get(k.transaction)) ?? null;
  }
}

const idOf = (k: { source: number; transaction: number }): TransactionId => ({ sourceId: BigInt(k.source), sequenceNumber: BigInt(k.transaction) });
function sync(path: string) {
  const fd = openSync(path, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** The pictures by file of both targets that can have them. */
export class PictureFiles {
  private readonly targets: Record<FileTarget, TargetFiles>;
  constructor(host: PictureFilesHost) { this.targets = { sim: new TargetFiles(host, 'sim'), phone: new TargetFiles(host, 'phone') }; }
  of(target: FileTarget): TargetFiles { return this.targets[target]; }
  tick() { for (const id of TARGETS) this.targets[id].tick(); }
  close() { for (const id of TARGETS) this.targets[id].close(); }
}
