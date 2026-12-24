// The ground's end of the space link of one craft: transfer frames, channel coding and COP-1 between the command layer and the socket.
// It decides nothing about who may send what; that is checked above. Clock and random numbers come from outside.
import { Cop1Error, FOP_STATE_NAMES, Fop1 } from '@klgs/cop1';
import type { ClcwReport, FopDirective, FopNotification, FopParameters, FopTransmit } from '@klgs/cop1';
import { decodeCadu, decodeCltu, encodeCadu, encodeCltu, flipBits } from '@klgs/link-coding';
import { TcSegmenter, TmReceiver, decodeClcw, encodeControlFrame, encodeTcFrame } from '@klgs/link-frames';
import type { Clcw, SegmentHeader } from '@klgs/link-frames';
import type { Cop1Directive, LinkFrameRecord, SpaceLinkView } from '@klgs/mission/api';

/** Every TM transfer frame of the craft has this length. */
export const TM_FRAME_LENGTH = 1115;
const TM_CODING = { interleave: 5, e: 16, randomizer: 'long' } as const;
/** Octets of a CADU on the socket: sync marker, frame, check symbols. */
export const CADU_LENGTH = 4 + TM_FRAME_LENGTH + 2 * 16 * 5;
/** Virtual and MAP channels of the uplink. */
export const UP = { sequenced: 0, expedited: 1 } as const;
export const MAP = { commands: 0, security: 1 } as const;
/** The largest segment that fits a TC frame of 1024 octets with segment header, security fields and error control. */
const MAX_SEGMENT = 994;
const FOP_DEFAULTS: FopParameters = { window: 10, t1Ms: 3000, limit: 3, timeoutType: 0 };
/** FARM-1's positive window. A larger FOP window would send frames that the craft refuses. */
const FARM_PW = 10;
/** The craft sends at least one frame a second, so this long without one means that the signal is gone. */
const SYNC_LOST_MS = 3000;
/** A report that comes this long after a frame tells what became of that frame. The timer T1 counts instead when it is longer. */
const SETTLE_MS = 3000;
const RECENT_KEPT = 200;
const RECENT_SHOWN = 30;
const DOWN_NAMES: Readonly<Record<number, string>> = { 0: 'live telemetry', 1: 'playback', 2: 'images', 7: 'idle' };
const UP_CHANNELS = [{ vc: UP.sequenced, name: 'commands', service: 'AD' }, { vc: UP.expedited, name: 'SAFE and expedited', service: 'BD' }] as const;

export interface TcParts { securityHeader: Uint8Array; data: Uint8Array; securityTrailer: Uint8Array }
/** Frame security (SDLS). Without it, frames go out and come in with no security fields. */
export interface LinkProtection {
  /** Why nothing can go out on this channel now, or null. `safe`: for the SAFE command, which is tried in more cases. */
  refusal(vc: number, mapId: number, safe?: boolean): string | null;
  /** New keys are on their way to the craft. A frame would come out with keys that the craft may not have any more. */
  readonly resetting: boolean;
  /** The same with the new keys of a resynchronization that the craft did not answer, or null when there was none. */
  protectAgain(vc: number, segmentHeader: SegmentHeader, data: Uint8Array): TcParts | null;
  /** Runs once per segment, before the frame enters COP-1, so a repeated frame is the same frame. */
  protect(vc: number, segmentHeader: SegmentHeader, data: Uint8Array): TcParts;
  /** The frame without its error control field; the same frame in clear, or null when it is refused. */
  unprotect(frame: Uint8Array, vc: number): Uint8Array | null;
  /** Security field lengths of the downlink channels that have them. */
  readonly tmLengths: Record<number, { headerLength: number; trailerLength: number }>;
  /** A frame with packets came on a downlink channel that has no protection. */
  clear(vc: number): void;
  /** True when the operational control field was a security report and not a CLCW. `clear`: it came on a channel without protection. */
  report(ocf: Uint8Array, clear: boolean): boolean;
}

/** The radio path. Error rate null: a cable, no errors. From 0.5 on nothing arrives. */
export interface LinkChannel {
  symbolErrorRate(direction: 'up' | 'down'): number | null;
  /** Time that an answer needs beyond the usual one: a long path or a slow downlink. T1 and the loss of signal allow for it. Default 0. */
  answerDelayMs?(): number;
  /** Counts a frame of the simulated ground, for the contact record and the instructor's view. */
  count(direction: 'up' | 'down', arrived: boolean): void;
}

/**
 * unknown: it may or may not have reached the craft. not-sent: it never left the ground. A confirmed command is on board
 * but says nothing about its execution.
 */
export type LinkOutcome = 'sent' | 'confirmed' | 'unknown' | 'not-sent';
/** What goes up as one: a command packet, or a PDU of the security procedures. */
export interface UplinkUnit {
  data: Uint8Array;
  mapId: number;
  /** After this time of `clock` nobody waits for the answer, so it must not go out or be repeated. */
  deadlineMs: number;
  /** The command number, or null for a security procedure. */
  commandId: number | null;
  /** A PDU of a file: nothing waits for it, a contact release included. */
  file?: boolean;
  /** SAFE: it goes out also when its number can not be stored. */
  always?: boolean;
  outcome(outcome: LinkOutcome, reason: string | null): void;
}

export interface SpaceLinkSaved { version: 1; vs: number; parameters: FopParameters; autoStart: boolean; /** Commands without a confirmation. */ open: number[] }

export interface SpaceLinkOptions {
  scid: number;
  /** The time for records. */
  now(): number;
  /** Milliseconds for waits and ages. It never goes back. */
  clock(): number;
  random(): number;
  channel: LinkChannel;
  /** A space packet from a good frame, in order. */
  deliver(packet: Uint8Array): void;
  event(kind: 'cop1_alert' | 'cop1_directive' | 'cop1_service' | 'cop1_lockout' | 'link_listener_failed', detail: Record<string, unknown>): void;
  /** Called after the numbers changed and before the frame goes out. False when they could not be stored; it must not throw. */
  save(): boolean;
  protection?: LinkProtection | null;
  saved?: SpaceLinkSaved;
}

export type CltuListener = (cltu: Uint8Array) => void;
/** Gives a CLTU to all listeners. One that throws stops nothing and is reported once: it only listens. */
export function tellCltu(listeners: Iterable<CltuListener>, cltu: Uint8Array, failed: WeakSet<CltuListener>, report: (text: string) => void) {
  for (const listener of listeners) {
    try { listener(cltu.slice()); }
    catch (e) { if (!failed.has(listener)) { failed.add(listener); report(e instanceof Error ? e.message : String(e)); } }
  }
}

interface Job { unit: UplinkUnit; waiting: number; unsent: boolean; open: boolean }
interface Piece { id: number; job: Job; header: SegmentHeader; data: Uint8Array }
type Fdu = TcParts & { header: SegmentHeader };
/** Sees received octets before decoding. Returns other octets to replace them, null to lose them. */
export type CaduFilter = (cadu: Uint8Array) => Uint8Array | readonly Uint8Array[] | null | void;
/** What is left of one CADU after all filters. Each one sees what the filter before it let through. */
export function filterCadus(filters: Iterable<CaduFilter>, cadu: Uint8Array): readonly Uint8Array[] {
  let all: readonly Uint8Array[] = [cadu];
  for (const filter of filters) {
    all = all.flatMap((c): readonly Uint8Array[] => {
      const out = filter(c);
      if (out === null) return [];
      if (!out) return [c];
      return out instanceof Uint8Array ? [out] : out;
    });
  }
  return all;
}

export const whole = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const NONE = new Uint8Array(0);
const NOT_STORED = 'the server can not store the numbers of the space link, so only SAFE goes out';
const sameStart = (a: Uint8Array, b: Uint8Array): boolean => a.length >= b.length && b.every((v, i) => a[i] === v);

/** Whether the octets look like a frame of the space link and not a bare packet. */
export const isCadu = (b: Uint8Array): boolean => b.length === CADU_LENGTH && b[0] === 0x1a && b[1] === 0xcf && b[2] === 0xfc && b[3] === 0x1d;

export class SpaceLink {
  private fop: Fop1<Fdu>;
  private tm: TmReceiver;
  private readonly segmenter = new TcSegmenter({ maxData: MAX_SEGMENT });
  private socket: ((bytes: Uint8Array) => void) | null = null;
  /** Ordered pieces that COP-1 did not take yet: its Wait_Queue holds one. */
  private queue: Piece[] = [];
  private readonly pieces = new Map<number, Piece>();
  private readonly jobs = new Set<Job>();
  private nextId = 1;
  private offered: number | null = null;
  private autoStart: boolean;
  /** The service should run as soon as a CLCW says where the craft stands. */
  private shouldStart = true;
  private stoppedByOperator = false;
  /** No automatic start on this connection yet, so a repetition that the craft asks for is one of before. */
  private firstStart = false;
  private clcw: { at: number; value: Clcw } | null = null;
  private lastGoodAt: number | null = null;
  private wasSynced = false;
  private readonly heard = new Map<number, number>();
  private readonly counts = { uncorrectable: 0, corrected: 0, cltus: 0, up: [0, 0] };
  private recent: LinkFrameRecord[] = [];
  private lastReject: string | null = null;
  /** Refused frames per downlink channel without protection. */
  private readonly clearFrames = new Map<number, number>();
  private readonly cltuListeners = new Set<CltuListener>();
  private readonly failedListeners = new WeakSet<CltuListener>();
  private readonly caduFilters = new Set<CaduFilter>();
  /** Set while the ground itself ends the service, so that the purged commands get the right reason. */
  private ending: string | null = null;
  /** The last sequence-controlled frame that went out: the number after it, and whether a CLCW came since. */
  private lastAd: { next: number; atMs: number; heard: boolean } | null = null;
  /** SAFE commands that wait for the end of a resynchronization. */
  private held: UplinkUnit[] = [];

  constructor(private readonly o: SpaceLinkOptions) {
    this.autoStart = o.saved?.autoStart ?? true;
    this.fop = this.newFop(o.saved?.parameters ?? FOP_DEFAULTS);
    if (o.saved) this.fop.directive({ type: 'set-vs', value: o.saved.vs }, o.now());
    this.tm = this.newReceiver();
  }

  // ---------- connection ----------
  connected(send: (bytes: Uint8Array) => void) {
    this.disconnected('the connection of the craft was replaced');
    this.socket = send;
    this.shouldStart = true; this.stoppedByOperator = false; this.firstStart = true;
    this.clcw = null; this.lastAd = null; this.lastGoodAt = null; this.wasSynced = false;
  }
  /** Nothing that waits may run on a later connection. */
  disconnected(reason: string) {
    if (this.socket) this.end(reason);
    for (const unit of this.held.splice(0)) unit.outcome('not-sent', reason);
    this.socket = null;
    this.shouldStart = true;
  }
  /** Gives up what waits and starts the service again with the next CLCW. */
  restart(reason: string) {
    this.end(reason);
    this.clcw = null; this.lastAd = null;
    this.shouldStart = true; this.stoppedByOperator = false;
  }
  private stored = true;
  get isConnected(): boolean { return this.socket !== null; }

  // ---------- uplink ----------
  /** Why a sequence-controlled command can not go now, or null. */
  refusal(mapId: number = MAP.commands): string | null {
    if (!this.socket) return 'the space link is not connected';
    if (this.fop.state >= 4) return `the sequence-controlled service is not active (${FOP_STATE_NAMES[this.fop.state]}): start it, or send expedited`;
    return this.o.protection?.refusal(UP.sequenced, mapId) ?? this.unstored();
  }
  expeditedRefusal(always = false): string | null {
    if (!this.socket) return 'the space link is not connected';
    return this.o.protection?.refusal(UP.expedited, MAP.commands, always) ?? (always ? null : this.unstored());
  }
  /** A number that is not stored could go out twice after a restart, and the craft would refuse the second frame. */
  private unstored(): string | null { return this.stored || this.store() ? null : NOT_STORED; }
  private store(): boolean { return (this.stored = this.o.save()); }
  /** Sequence-controlled (Type-AD) on VC 0. Returns why not, or null when COP-1 has it. */
  sendSequenced(unit: UplinkUnit): string | null {
    this.expire();
    const refused = this.expired(unit) ?? this.refusal(unit.mapId);
    if (refused) return refused;
    const job = this.open(unit);
    this.queue.push(...this.split(job));
    this.pump();
    return null;
  }
  /** Expedited (Type-BD) on VC 1: no confirmation and no repeat, and a lockout does not stop it. */
  sendExpedited(unit: UplinkUnit): string | null {
    const refused = this.expired(unit) ?? this.expeditedRefusal(unit.always);
    if (refused) return refused;
    if (unit.always) {
      // COP-1 would repeat an older command after SAFE and undo it.
      if (this.jobs.size) { this.end('SAFE went out before it was confirmed'); this.shouldStart = !this.stoppedByOperator; }
      if (this.o.protection?.resetting) { this.held.push(unit); return null; }
    }
    return this.expedite(unit);
  }
  private expedite(unit: UplinkUnit): string | null {
    const pieces = this.split({ unit, waiting: 0, unsent: true, open: false }, false);
    const air = (fdu: Fdu) => this.radiate(UP.expedited, 'BD', 0, this.frame(UP.expedited, true, 0, fdu), []);
    let sent = false;
    try {
      for (const { header, data } of pieces) {
        const fdu = this.protect(UP.expedited, header, data);
        if (!this.store() && !unit.always) { if (!sent) return NOT_STORED; unit.outcome('unknown', NOT_STORED); return null; }
        air(fdu); sent = true;
      }
      // The craft takes the one or the other.
      if (unit.always) for (const { header, data } of pieces) { const parts = this.o.protection?.protectAgain(UP.expedited, header, data); if (parts) air({ header, ...parts }); }
    } catch (e) {
      const why = `frame security refused it: ${(e as Error).message}`;
      if (!sent) return why;
      unit.outcome('unknown', why); return null;
    }
    unit.outcome('sent', null);
    return null;
  }
  /** Sends the SAFE commands that waited for the end of a resynchronization. */
  release() {
    if (this.o.protection?.resetting) return;
    for (const unit of this.held.splice(0)) {
      const refused = this.expired(unit) ?? this.expeditedRefusal(true) ?? this.expedite(unit);
      if (refused) unit.outcome('not-sent', refused);
    }
  }
  /** Commands that COP-1 has and the craft did not confirm yet. */
  get pending(): number { return [...this.jobs].filter((j) => j.unit.commandId !== null).length; }
  /** Whether anything still waits for its confirmation. */
  get busy(): boolean { return this.jobs.size > 0; }
  /** Something other than a PDU of a file is waiting for its confirmation. */
  get commanding(): boolean { return [...this.jobs].some((j) => !j.unit.file); }

  /** No frame of a command goes out after its deadline, so this runs before everything that could repeat one. */
  private expire() {
    const now = this.o.clock();
    if ([...this.jobs].some((j) => now >= j.unit.deadlineMs)) { this.end('no confirmation before the deadline'); this.shouldStart = !this.stoppedByOperator; }
  }
  private expired(unit: UplinkUnit): string | null { return this.o.clock() >= unit.deadlineMs ? 'it reached the transmitter after its time' : null; }
  private open(unit: UplinkUnit): Job {
    const job: Job = { unit, waiting: 0, unsent: true, open: true };
    this.jobs.add(job);
    return job;
  }
  private split(job: Job, track = true): Piece[] {
    return this.segmenter.segment(job.unit.data, job.unit.mapId).map((s) => {
      const piece = { id: this.nextId++, job, header: s.segmentHeader, data: s.data };
      if (track) { this.pieces.set(piece.id, piece); job.waiting++; }
      return piece;
    });
  }
  private protect(vc: number, header: SegmentHeader, data: Uint8Array): Fdu {
    return { header, ...(this.o.protection?.protect(vc, header, data) ?? { securityHeader: NONE, data, securityTrailer: NONE }) };
  }
  /** Gives COP-1 the next piece. It holds one that waits, so the others stay here in order. */
  private pump() {
    while (this.socket && this.offered === null && this.queue.length && this.fop.state < 4) {
      const piece = this.queue.shift()!;
      let fdu: Fdu;
      try { fdu = this.protect(UP.sequenced, piece.header, piece.data); }
      catch (e) { this.settle(piece.job, piece.job.unsent ? 'not-sent' : 'unknown', `frame security refused it: ${(e as Error).message}`); continue; }
      if (!this.store()) { this.settle(piece.job, piece.job.unsent ? 'not-sent' : 'unknown', NOT_STORED); continue; }
      this.offered = piece.id;
      this.fop.requestAd(piece.id, fdu, this.o.clock());
    }
  }
  private settle(job: Job, outcome: LinkOutcome, reason: string | null) {
    if (!job.open) return;
    job.open = false;
    this.jobs.delete(job);
    this.queue = this.queue.filter((p) => p.job !== job);
    for (const [id, p] of this.pieces) if (p.job === job) this.pieces.delete(id);
    job.unit.outcome(outcome, reason);
  }
  /** Ends the service and gives up everything that waits. */
  private end(reason: string) {
    this.ending = reason;
    try {
      const now = this.o.clock();
      // Terminate purges nothing while the service is suspended.
      if (this.fop.view().suspended) this.fop.directive({ type: 'resume' }, now);
      if (this.fop.state < 6) this.fop.directive({ type: 'terminate' }, now);
      this.purge(reason);
    } finally { this.ending = null; }
    this.store();
  }
  private purge(reason: string) {
    this.offered = null;
    for (const job of [...this.jobs]) this.settle(job, 'unknown', `not confirmed, outcome unknown: ${reason}${job.unsent ? ' (it had not been transmitted)' : ''}`);
  }

  // ---------- COP-1 ----------
  private get extraMs(): number { return this.o.channel.answerDelayMs?.() ?? 0; }
  private newFop(parameters: FopParameters): Fop1<Fdu> {
    return new Fop1<Fdu>({ parameters, extraDelayMs: () => this.extraMs, lower: { transmit: (t) => this.transmit(t), abort: () => undefined }, notify: (n) => this.notified(n) });
  }
  /** Answers at once, so no frame ever waits below COP-1 and nothing is left to drop after an alert. */
  private transmit(t: FopTransmit<Fdu>) {
    const now = this.o.clock();
    if (!this.socket) { this.fop.lowerReject(t.type, now); return; }
    const flags = t.retransmission ? ['repeated'] : [];
    if (t.type === 'BC') {
      const command = t.control.type === 'unlock' ? { type: 'unlock' as const } : { type: 'setVr' as const, vr: t.control.vr };
      this.radiate(UP.sequenced, 'BC', null, encodeControlFrame(command, { scid: this.o.scid, vcid: UP.sequenced }, { fecf: true }), [...flags, t.control.type]);
    } else {
      const ns = t.type === 'AD' ? t.ns : 0, piece = typeof t.id === 'number' ? this.pieces.get(t.id) : undefined;
      if (t.type === 'AD') this.lastAd = { next: t.retransmission && this.lastAd ? this.lastAd.next : (ns + 1) & 0xff, atMs: now, heard: false };
      if (piece?.job.unsent) { piece.job.unsent = false; piece.job.unit.outcome('sent', null); }
      this.radiate(UP.sequenced, t.type, ns, this.frame(UP.sequenced, t.type === 'BD', ns, t.fdu), flags);
    }
    this.fop.lowerAccept(t.type, now);
  }
  private frame(vcid: number, bypass: boolean, sequenceNumber: number, fdu: Fdu): Uint8Array {
    return encodeTcFrame({
      bypass, controlCommand: false, scid: this.o.scid, vcid, sequenceNumber, segmentHeader: fdu.header,
      securityHeader: fdu.securityHeader, data: fdu.data, securityTrailer: fdu.securityTrailer,
    }, { fecf: true });
  }
  private notified(n: FopNotification) {
    switch (n.type) {
      case 'fdu-accept': if (n.id === this.offered) this.offered = null; this.pump(); break;
      case 'fdu-confirm': {
        const piece = this.pieces.get(n.id as number);
        if (!piece) break;
        this.pieces.delete(piece.id);
        if (--piece.job.waiting === 0) this.settle(piece.job, 'confirmed', null);
        break;
      }
      case 'fdu-reject': case 'fdu-negative-confirm': {
        if (n.id === this.offered) this.offered = null;
        // The alert that comes with a purge settles these with its text.
        const piece = this.pieces.get(n.id as number);
        if (piece && n.type === 'fdu-reject' && n.reason !== 'purged') this.settle(piece.job, piece.job.unsent ? 'not-sent' : 'unknown', `COP-1 refused it (${n.reason})`);
        break;
      }
      case 'alert': this.alerted(n); break;
      case 'directive-reject': this.lastReject = n.reason; break;
      case 'directive-confirm': if (n.directive.type.startsWith('init-ad')) this.o.event('cop1_service', { state: 'active', how: n.directive.type }); break;
      case 'directive-negative-confirm': this.o.event('cop1_directive', { directive: n.directive.type, result: 'failed' }); break;
      default: break;
    }
  }
  private alerted(n: Extract<FopNotification, { type: 'alert' }>) {
    this.o.event('cop1_alert', { code: n.code, text: n.text, purged: this.pending, ...(this.ending ? { reason: this.ending } : {}) });
    this.purge(this.ending ?? n.text);
    // The path was the trouble, not the protocol: try again when the craft is heard. The others need an operator's decision.
    if (n.code === 'T1' || n.code === 'limit' || n.code === 'LLIF') this.shouldStart = !this.stoppedByOperator;
  }
  /**
   * Whether the last CLCW tells what became of every frame sent so far. Before that, a frame on its way could take the number that
   * the next command gets, and the craft's report would confirm the wrong one.
   */
  private get settled(): boolean {
    const { lastAd, clcw } = this;
    return !lastAd || (!!clcw && lastAd.heard && (clcw.value.reportValue === lastAd.next || clcw.at - lastAd.atMs >= Math.max(SETTLE_MS, this.fop.view().t1Ms) + this.extraMs));
  }
  /** V(S) stays behind after a purge, so it goes to the number the craft expects before the service starts again. */
  private align() {
    if (this.clcw && this.fop.state === 6) this.fop.directive({ type: 'set-vs', value: this.clcw.value.reportValue }, this.o.clock());
  }
  /** A directive of the COMMS console. Returns why not, or null when COP-1 took it. */
  directive(name: Cop1Directive, value?: number | boolean): string | null {
    if (name === 'auto-start') {
      if (typeof value !== 'boolean') return 'bad arguments';
      this.autoStart = value;
      if (value) { this.shouldStart = true; this.stoppedByOperator = false; }
      this.store();
      return null;
    }
    const directive = toDirective(name, value);
    if (!directive) return 'bad arguments';
    if (!this.socket) return 'the space link is not connected';
    this.expire();
    if (directive.type.startsWith('init-ad') && this.fop.state === 6 && (!this.settled || (directive.type === 'init-ad' && !this.clcw))) return 'the spacecraft did not report yet which command frames it has: try again in a few seconds';
    if (directive.type === 'set-window' && directive.value > FARM_PW) return `the window is at most ${FARM_PW}, the window of the craft`;
    if (directive.type === 'init-ad-set-vr' && this.clcw?.value.lockout) return 'the craft is in lockout and ignores Set V(R): start with Unlock';
    if (directive.type === 'terminate' && this.fop.view().suspended) this.fop.directive({ type: 'resume' }, this.o.clock());
    if (directive.type === 'init-ad' || directive.type === 'init-ad-clcw' || directive.type === 'init-ad-unlock') this.align();
    this.lastReject = null;
    if (directive.type === 'terminate') this.ending = 'an operator ended the service';
    try { this.fop.directive(directive, this.o.clock()); }
    catch (e) { if (e instanceof Cop1Error) return 'bad arguments'; throw e; }
    finally { this.ending = null; }
    if (this.lastReject) return REJECTS[this.lastReject] ?? this.lastReject;
    if (directive.type === 'terminate') { this.shouldStart = false; this.stoppedByOperator = true; }
    if (directive.type.startsWith('init-ad')) { this.shouldStart = false; this.stoppedByOperator = false; }
    this.store();
    this.pump();
    return null;
  }

  /** Called by the server's timer: T1, the deadlines and the loss of the signal. */
  tick() {
    this.expire(); this.release();
    this.fop.tick(this.o.clock());
    if (this.wasSynced && !this.synced()) this.wasSynced = false;
  }

  /** Counts the frame, passes it over the simulated radio path and hands it to the socket. */
  private radiate(vc: number, type: 'AD' | 'BC' | 'BD', count: number | null, frame: Uint8Array, flags: string[]) {
    const cltu = encodeCltu(frame, { randomize: true });
    this.counts.cltus++; this.counts.up[vc]++;
    this.note({ atMs: this.o.now(), direction: 'up', vc, type, count, flags, length: frame.length, result: 'sent' });
    tellCltu(this.cltuListeners, cltu, this.failedListeners, (text) => this.o.event('link_listener_failed', { text }));
    this.o.channel.count('up', this.air(cltu, this.o.channel.symbolErrorRate('up'), frame));
  }
  /** Returns whether the frame can be read at the other end. */
  private air(cltu: Uint8Array, rate: number | null, frame: Uint8Array): boolean {
    if (!this.socket || (rate !== null && rate >= 0.5)) return false;
    const received = rate ? flipBits(cltu, rate, this.o.random) : cltu;
    this.socket(received);
    return !rate || sameStart(decodeCltu(received, { randomize: true }).frameBytes, frame);
  }

  // ---------- downlink ----------
  private newReceiver(): TmReceiver {
    const p = this.o.protection;
    return new TmReceiver({
      scid: this.o.scid, frameLength: TM_FRAME_LENGTH, fecf: true,
      ...(p ? { security: p.tmLengths, unprotect: (frame: Uint8Array, vc: number) => p.unprotect(frame, vc) } : {}),
      onOcf: (ocf, vc) => this.control(ocf, vc),
    });
  }
  /** Anybody can make a frame for such a channel. */
  private isClear(vc: number): boolean { return !!this.o.protection && !(vc in this.o.protection.tmLengths); }
  private synced(): boolean { return this.lastGoodAt !== null && this.o.clock() - this.lastGoodAt < SYNC_LOST_MS + this.extraMs; }
  /** One CADU as the craft sent it. */
  /** Takes a coded frame. `rate` is the symbol error rate of the path when the craft sent it. */
  receive(sent: Uint8Array, rate = this.o.channel.symbolErrorRate('down')) {
    if (rate !== null && rate >= 0.5) { this.o.channel.count('down', false); return; }
    for (const cadu of filterCadus(this.caduFilters, rate ? flipBits(sent, rate, this.o.random) : sent)) this.decode(cadu);
  }
  private decode(bytes: Uint8Array) {
    const atMs = this.o.now(), at = this.o.clock();
    const coded = decodeCadu(bytes, { ...TM_CODING, frameLength: TM_FRAME_LENGTH });
    this.o.channel.count('down', coded.ok);
    if (!coded.ok) {
      this.counts.uncorrectable++;
      this.note({ atMs, direction: 'down', vc: null, type: 'unreadable', count: null, flags: [], length: bytes.length, result: coded.sync ? 'uncorrectable' : 'no sync' });
      return;
    }
    this.counts.corrected += coded.correctedSymbols;
    const got = this.tm.receive(coded.frame);
    // The frame header is readable also when security refused the rest.
    const f = coded.frame, vc = (f[1] >> 1) & 7;
    const idle = (((f[4] & 7) << 8) | f[5]) === 0x7fe, refused = got.ok && !idle && this.isClear(vc);
    this.note({
      atMs, direction: 'down', vc, type: idle ? 'idle' : 'TM', count: f[3], length: f.length, result: refused ? 'security' : got.ok ? 'ok' : got.reason,
      flags: [...(coded.correctedSymbols ? [`corrected ${coded.correctedSymbols}`] : []), ...(got.ok && got.lost ? [`lost ${got.lost}`] : [])],
    });
    if (refused) { this.clearFrames.set(vc, (this.clearFrames.get(vc) ?? 0) + 1); this.o.protection!.clear(vc); }
    if (!got.ok || refused) return;
    this.lastGoodAt = at; this.heard.set(vc, at);
    if (!this.wasSynced) { this.wasSynced = true; if (!this.stoppedByOperator) this.shouldStart = true; }
    for (const packet of got.packets) this.o.deliver(packet);
  }
  /** Reports count only on protected channels. */
  private control(ocf: Uint8Array, vc: number) {
    const clear = this.isClear(vc);
    if (this.o.protection?.report(ocf, clear) || clear) return;
    let c: Clcw;
    try { c = decodeClcw(ocf); } catch { return; }
    if (c.vcid !== UP.sequenced || c.copInEffect !== 1) return;
    const now = this.o.clock(), hadLockout = this.clcw?.value.lockout ?? false;
    this.clcw = { at: now, value: c };
    if (this.lastAd) this.lastAd.heard = true;
    if (c.lockout !== hadLockout) this.o.event('cop1_lockout', { active: c.lockout, text: c.lockout ? 'The craft is in lockout: it refuses every sequence-controlled command until Unlock. SAFE still goes out.' : 'The craft left lockout.' });
    this.expire();
    this.fop.clcw(reportOf(c), now);
    if (this.shouldStart && this.autoStart && this.socket && this.settled && this.fop.state === 6 && !c.lockout) {
      const first = this.firstStart;
      this.shouldStart = this.firstStart = false;
      if (first && c.retransmit && !c.wait) {
        // The craft still asks for a frame that nobody has any more, and the CLCW check does not pass with that flag (232.1-B-2, table 5-1
        // E4). Set V(R) clears it (table 6-1 E8), here with the number that the craft expects already.
        this.o.event('cop1_directive', { directive: 'init-ad-set-vr', value: c.reportValue, auto: true, reason: 'the craft still asked for the repetition of a frame of the connection before' });
        this.fop.directive({ type: 'init-ad-set-vr', value: c.reportValue }, now);
      } else {
        this.align();
        this.fop.directive({ type: 'init-ad-clcw' }, now);
        // The check is about the state that this report tells, so there is no need to wait for the next one.
        this.fop.clcw(reportOf(c), now);
      }
    }
    this.pump();
  }

  // ---------- simulation hooks ----------
  /** Octets of another transmitter on the uplink. They reach the craft and change no counter here. */
  airForeign(bytes: Uint8Array, rate: number) {
    if (this.socket && rate < 0.5) this.socket(rate > 0 ? flipBits(bytes, rate, this.o.random) : bytes);
  }
  onCltu(listener: CltuListener): () => void { this.cltuListeners.add(listener); return () => { this.cltuListeners.delete(listener); }; }
  onCadu(filter: CaduFilter): () => void { this.caduFilters.add(filter); return () => { this.caduFilters.delete(filter); }; }

  // ---------- state ----------
  private note(r: LinkFrameRecord) {
    this.recent.push(r);
    // 200 each way: the downlink must not push out the few frames that went up.
    if (this.recent.filter((x) => x.direction === r.direction).length > RECENT_KEPT) this.recent.splice(this.recent.findIndex((x) => x.direction === r.direction), 1);
  }
  /** Header fields of the last frames, newest first. */
  frames(max = RECENT_KEPT * 2): LinkFrameRecord[] { return this.recent.slice(-max).reverse(); }
  /** `open`: commands whose outcome a restarted server can not know. */
  snapshot(): SpaceLinkSaved {
    const { vs, window, t1Ms, limit, timeoutType } = this.fop.view();
    return { version: 1, vs, parameters: { window, t1Ms, limit, timeoutType }, autoStart: this.autoStart, open: [...this.jobs].flatMap((j) => j.unit.commandId ?? []) };
  }
  view(): Omit<SpaceLinkView, 'security'> {
    const now = this.o.clock(), tm = this.tm.snapshot(), fop = this.fop.view(), c = this.clcw;
    return {
      scid: this.o.scid,
      down: {
        sync: this.synced() ? 'locked' : 'none', frames: tm.frames, lost: tm.lost, uncorrectable: this.counts.uncorrectable, correctedSymbols: this.counts.corrected, crcErrors: tm.crcErrors,
        channels: tm.channels.map((ch) => ({
          vc: ch.vc, name: DOWN_NAMES[ch.vc] ?? `VC ${ch.vc}`, frames: ch.frames, idle: ch.idle, gaps: ch.gaps, lastCount: ch.lastCount,
          ageMs: this.heard.has(ch.vc) ? now - this.heard.get(ch.vc)! : null, packets: ch.packets, securityErrors: ch.securityErrors + (this.clearFrames.get(ch.vc) ?? 0),
        })),
      },
      up: { cltus: this.counts.cltus, channels: UP_CHANNELS.map((ch) => ({ ...ch, frames: this.counts.up[ch.vc] })) },
      clcw: c && {
        ageMs: now - c.at, vc: c.value.vcid, noRf: c.value.noRf, noBitLock: c.value.noBitLock, lockout: c.value.lockout, wait: c.value.wait,
        retransmit: c.value.retransmit, farmB: c.value.farmB, reportValue: c.value.reportValue,
      },
      fop: { ...fop, waiting: fop.waiting + this.queue.length, commands: this.pending, autoStart: this.autoStart },
      recent: this.frames(RECENT_SHOWN),
    };
  }
}

const reportOf = ({ lockout, wait, retransmit, farmB, reportValue }: Clcw): ClcwReport => ({ lockout, wait, retransmit, farmB, reportValue });

const REJECTS: Readonly<Record<string, string>> = {
  'service-active': 'the service is running: end it first', 'bc-busy': 'a control command is still on its way',
  suspended: 'the service is suspended: resume it first', 'not-suspended': 'the service is not suspended', invalid: 'COP-1 does not take this directive or its value now',
};

function toDirective(name: Exclude<Cop1Directive, 'auto-start'>, value: number | boolean | undefined): FopDirective | null {
  switch (name) {
    case 'init-ad': case 'init-ad-clcw': case 'init-ad-unlock': case 'terminate': case 'resume': return { type: name };
    case 'set-timeout-type': return value === 0 || value === 1 ? { type: name, value } : null;
    case 'init-ad-set-vr': case 'set-vs': return whole(value, 0, 255) ? { type: name, value } : null;
    case 'set-window': return whole(value, 0, 255) ? { type: name, value } : null;
    case 'set-t1': return whole(value, 100, 600_000) ? { type: name, value } : null;
    case 'set-limit': return whole(value, 1, 255) ? { type: name, value } : null;
    default: return null;
  }
}

/** For tests and simulators: the coding of the downlink. */
export const encodeDownlink = (frame: Uint8Array): Uint8Array => encodeCadu(frame, TM_CODING);
