// Frame security of one space link on the ground, and the key procedures. The caller checks who may do what.
// Key octets never leave this class except through `keyText` (the key file of the run) and `reset` (the message to the craft).
import { createHash } from 'node:crypto';
import { decodeSpacePacket, encodeSpacePacket } from '@klgs/link-frames';
import {
  EpInitiator, KeyFile, KeyStore, SECURITY_LENGTHS, SaTable, SecurityError, applySecurity, decodeFsr, exportSecretKeyFile, isFsr,
  missionPlan, processSecurity, provision, resynchronize, sameChannel, splitProtected,
} from '@klgs/link-security';
import type { Channel, EpCommand, EpReply, FrameSecurityReport, SaPlan, SaSnapshot, SaState } from '@klgs/link-security';
import { NO_RESPONSE_MS } from '@klgs/mission/systems/timeline';
import type { LinkProcedure, LinkProcedureArgs, LinkSecurityView } from '@klgs/mission/api';
import type { SegmentHeader } from '@klgs/link-frames';
import { MAP, UP, whole } from './spaceLink';
import type { LinkProtection, TcParts, UplinkUnit } from './spaceLink';

/** The time and quality fields that every telemetry packet of the craft starts with. */
const TM_SECONDARY_HEADER = 9;
/** More than a single damaged or late frame. */
const STRANGE_FRAMES = 3;
/** The craft answers link_reset at once. */
const RESET_WAIT_MS = 5000;
/** Resynchronizations in a row that the ground starts by itself, without a good frame in between. */
const MAX_REPAIRS = 3;
/**
 * Numbers left out at the start of a server that did not stop in order: SAFE goes out also when its number could not be stored.
 * From FEW_FROM numbers without a frame on board on, it is a few only, and MAX_SKIPPED is the end: the window of the craft is 1024.
 */
const RESTART_SKIP = 32, FEW_SKIP = 4, FEW_FROM = 512, MAX_SKIPPED = 900;
/** The older copy is one save behind the newest file, and that save can be the skip of a start. */
const OLDER_SKIP = 3 * RESTART_SKIP;
/** An SA of which more than half is used is near its end. */
const HALF_OF_TC = 0x8000_0000;
/** The PDUs of the key procedures and their replies travel in space packets with this APID. */
export const PROCEDURE_APID = 12;
const STANDBY_OFFSET = 10;
const FIRST_SESSION_KEY = 128;
const DEFAULT_MASTER_KEY = 1;
const HISTORY = 50;
/** The same rejected frame again within this time makes no new row in the log. */
const REJECT_QUIET_MS = 10_000;
const OCF_LENGTH = 4;
const TM_HEADER_LENGTH = 6;
/** Numbers per association that wait for a report: as many as the window of the craft takes, so that none that it can accept is missing. */
const SENT_KEPT = 1024;

export interface LinkSecuritySaved {
  version: 1;
  sas: SaSnapshot;
  /** What the craft has, as far as the ground knows; null after a change that the craft did not confirm. */
  craft: [number, SaState | null][];
  craftKeys: [number, string][];
  verified: [number, number][];
  /** Changes made here that the craft may not have. The same procedure sends them again. */
  unconfirmed: string[];
  /** Per uplink association, the numbers that starts left out since the last frame that the craft reported. */
  skipped?: [number, number][];
  /** A one-way mark of the first keys that these keys come from. */
  firstKeys?: string;
  /** The saved keys and numbers did not fit together, so the ground can not know what the craft has. */
  lost: boolean;
}
/** The body of the link_reset message. SECRET: it carries the keys. */
export interface LinkResetMessage { type: 'link_reset'; keys: unknown; tcNumbersFrom: Record<string, number> }

export interface LinkSecurityOptions {
  scid: number;
  /** The time for records. */
  now(): number;
  /** Milliseconds for waits and ages. It never goes back. */
  clock(): number;
  random(size: number): Uint8Array;
  /** The first keys of the mission. */
  file: KeyFile;
  uplink: { refusal(): string | null; send(unit: UplinkUnit): string | null };
  /** For the security log. */
  report(kind: 'frame_rejected' | 'unknown_sender' | 'link_security', level: 'info' | 'caution', text: string): void;
  save(): boolean;
  /** A resynchronization ended. Null: both sides have the new keys. Otherwise why not, and the ground goes on with what it had. */
  resetEnded(problem: string | null, reason: string): void;
  /** There was a save and it could not be read. */
  damaged?: boolean;
  /** The craft takes link_reset. Another one has to go to plain packets when the keys do not fit any more. */
  resettable: boolean;
  saved?: { state: LinkSecuritySaved; keys: string };
}

interface Procedure { id: number; name: string; atMs: number; state: 'waiting' | 'done' | 'failed'; detail: string }
/** Undefined: another reply. A string: what is wrong. */
type Check = (reply: EpReply) => { ok: boolean; text: string } | undefined;
interface Step {
  name: string;
  /** Changes the ground's side and returns the PDU, or null for a step of the ground alone. Throws a SecurityError to refuse. */
  make(): Uint8Array | null;
  /** Null: the craft has no reply for it, so its delivery is all there is to know. */
  check: Check | null;
  /** A step of the ground alone, and what to show for it. */
  local?: string;
  /** The change that has to be sent again if this step fails. */
  change?: string;
}
interface Run { procedure: Procedure; steps: Step[]; at: number; token: number; deadlineMs: number; result: string }

const SA_AFTER: Partial<Record<LinkProcedure, SaState>> = { 'create-sa': 'unkeyed', 'rekey-sa': 'keyed', 'start-sa': 'operational', 'stop-sa': 'keyed', 'expire-sa': 'unkeyed', 'delete-sa': 'null' };
const REJECTED = {
  'bad-spi': 'an association that is not in use on that channel', 'bad-mac': 'a wrong authentication code', 'bad-sequence': 'a sequence number that is old or too far ahead', 'bad-padding': 'wrong padding',
} as const;
const PROCEDURES: ReadonlySet<unknown> = new Set<LinkProcedure>([
  'otar', 'activate-keys', 'deactivate-keys', 'destroy-keys', 'verify-keys', 'key-inventory', 'create-sa', 'rekey-sa', 'start-sa', 'stop-sa', 'expire-sa', 'delete-sa', 'sa-status',
  'read-arsn', 'set-arsn', 'set-arsn-window', 'ping', 'log-status', 'dump-log', 'erase-log', 'self-test', 'reset-alarm', 'use-sa', 'change-key',
]);
/** The arguments come from a console as they are, also those that the procedure does not use. */
function validArgs(a: LinkProcedureArgs): boolean {
  const number = (v: unknown, min: number, max: number) => v === undefined || whole(v, min, max);
  return number(a.masterKeyId, 0, 127) && number(a.keyId, 0, 0xffff) && number(a.spi, 1, 65534) && number(a.counter, 0, 0xffff_ffff) && number(a.window, 1, 0xffff_ffff)
    && (a.keyIds === undefined || (Array.isArray(a.keyIds) && a.keyIds.length > 0 && a.keyIds.length <= 20 && a.keyIds.every((k) => whole(k, 0, 0xffff))));
}

export class LinkSecurity implements LinkProtection {
  private sas: SaTable;
  private initiator: EpInitiator;
  private craft: Map<number, SaState | null>;
  private craftKeys: Map<number, string>;
  private verified: Map<number, number>;
  private readonly unconfirmed: Set<string>;
  private readonly plan: SaPlan[];
  private procedures: Procedure[] = [];
  private run: Run | null = null;
  private nextId = 1;
  private token = 0;
  private packetCount = 0;
  /** Between link_reset and its answer: the new associations, which replace the old ones only when the craft has them too. */
  private pending: { sas: SaTable; reason: string; deadlineMs: number } | null = null;
  /** The new keys of a resynchronization without an answer: the craft may have them. */
  private doubt: SaTable | null = null;
  private repairs = 0;
  private told = false;
  /** The craft's reports without protection were mentioned on this connection. */
  private toldUnverified = false;
  private readonly skipped: Map<number, number>;
  private firstKeys: string | undefined;
  private lost: boolean;
  /** No numbers of an earlier run and no resynchronization yet: the craft may be ahead, or may have lost its state. */
  private fresh: boolean;
  /** Protected telemetry frames rejected on this connection before the first good one. Null after that. */
  private strange: number | null = null;
  private fsr: { at: number; value: FrameSecurityReport } | null = null;
  /**
   * The low 8 bits of the numbers this ground used per uplink association, oldest first, since the last one that the craft reported.
   * Not saved: a new server starts with a baseline.
   */
  private readonly sent = new Map<number, number[]>();
  /** A report came since the craft connected or the keys changed, so that the next change in it comes from a new frame. */
  private baseline = false;
  /** The association of the last good frame per downlink channel. */
  private readonly downlink = new Map<number, number>();
  private readonly rejected = new Map<string, number>();
  readonly tmLengths: LinkProtection['tmLengths'];

  constructor(private readonly o: LinkSecurityOptions) {
    this.plan = missionPlan(o.scid);
    this.tmLengths = Object.fromEntries(this.plan.flatMap((p) => p.channels.flatMap((c) => (c.link === 'tm' ? [[c.vcid, SECURITY_LENGTHS.tm]] : []))));
    const s = o.saved?.state;
    const restored = o.saved && restore(o.saved);
    this.sas = restored ?? provision('ground', o.file, this.plan);
    this.skipped = new Map(restored ? s?.skipped : undefined);
    this.firstKeys = restored ? s?.firstKeys : markOf(o.file);
    this.lost = s?.lost ?? !!o.damaged;
    this.fresh = !o.saved && !o.damaged;
    if (o.saved && !restored) {
      this.lost = true;
      o.report('link_security', 'caution', this.unusable);
    }
    this.initiator = new EpInitiator(this.sas, { random: o.random });
    const known = restored ? s : undefined;
    this.craft = new Map(known?.craft ?? this.planned());
    this.craftKeys = new Map(known?.craftKeys); this.verified = new Map(known?.verified); this.unconfirmed = new Set(known?.unconfirmed);
  }
  /** Both ends start from the same plan. */
  private planned(): [number, SaState][] { return this.plan.map((p) => [p.spi, p.keyId === null ? 'unkeyed' : 'operational']); }

  // ---------- frames ----------
  private up(vcid: number, mapId: number): Channel { return { link: 'tc', scid: this.o.scid, vcid, mapId }; }
  private down(vcid: number): Channel { return { link: 'tm', scid: this.o.scid, vcid }; }
  /** A new connection. Returns whether both sides should start again together before the first command. */
  connected(): boolean { this.disconnected(); this.strange = 0; this.repairs = 0; this.told = false; this.toldUnverified = false; this.baseline = false; return this.fresh || this.lost; }
  disconnected() { this.endReset('the connection of the craft ended'); }
  /**
   * The ground should start a resynchronization by itself: it can not use its own numbers, or the craft has other keys or lower numbers,
   * as after a loss of its state: not one good frame since it connected or since the last try.
   */
  needsRepair(): boolean { return this.o.resettable && !this.pending && this.repairs < MAX_REPAIRS && (this.strange ?? 0) >= STRANGE_FRAMES; }
  /** Why only SAFE can go, or null. */
  get problem(): string | null { return this.lost ? this.unusable : null; }
  private get unusable(): string { return `the saved keys and numbers of the space link can not be used: ${this.remedy}`; }
  private get mismatch(): string | null {
    return !this.pending && (this.strange ?? 0) >= STRANGE_FRAMES && !this.needsRepair() ? `the frames of the spacecraft do not pass with the keys of the ground: ${this.remedy}` : null;
  }
  private get remedy(): string { return this.o.resettable ? 'the link has to be resynchronized' : 'this spacecraft has to be switched to plain packets (action link_plain)'; }
  get resetting(): boolean { return this.pending !== null; }
  refusal(vc: number, mapId: number, safe = false): string | null {
    if (this.lost && !safe) return this.unusable;
    if (this.pending && !safe) return 'the keys and numbers of the link are being replaced';
    const channel = this.up(vc, mapId), spi = this.sas.sendingSa(channel);
    return spi !== null && this.sas.operationalFor(channel).includes(spi) ? null : 'no security association with an active key works on this channel';
  }
  protect(vc: number, segment: SegmentHeader, data: Uint8Array): TcParts { return this.apply(this.sas, vc, segment, data); }
  protectAgain(vc: number, segment: SegmentHeader, data: Uint8Array): TcParts | null { return this.doubt && this.apply(this.doubt, vc, segment, data); }
  private apply(sas: SaTable, vc: number, segment: SegmentHeader, data: Uint8Array): TcParts {
    // The MAC covers the virtual channel and the segment header; the other header bits count as zero.
    const primaryHeader = Uint8Array.of((this.o.scid >> 8) & 3, this.o.scid & 0xff, vc << 2, 0, 0);
    const { securityHeader, data: out, securityTrailer } = applySecurity(sas, { link: 'tc', primaryHeader, segmentHeader: (segment.sequenceFlags << 6) | segment.mapId, data });
    this.noteSent(securityHeader);
    return { securityHeader, data: out, securityTrailer };
  }
  unprotect(frame: Uint8Array, vc: number): Uint8Array | null {
    const { headerLength, trailerLength } = SECURITY_LENGTHS.tm;
    const start = TM_HEADER_LENGTH + headerLength, end = frame.length - OCF_LENGTH - trailerLength;
    if (end < start) return null;
    const got = processSecurity(this.sas, { link: 'tm', primaryHeader: frame.subarray(0, TM_HEADER_LENGTH), ...splitProtected('tm', frame.subarray(TM_HEADER_LENGTH, frame.length - OCF_LENGTH)) });
    // Without usable numbers every frame counts, also one that passes with the first keys.
    if (this.lost && !this.pending) this.strange = (this.strange ?? 0) + 1;
    if (got.status !== 'ok') {
      // The view says so already.
      if (this.lost) return null;
      if (this.strange !== null) this.strange++;
      const { mismatch } = this;
      if (mismatch && !this.told) { this.told = true; this.o.report('link_security', 'caution', mismatch); }
      this.reject(`down ${got.status} ${vc}`, `The ground rejected a telemetry frame on virtual channel ${vc}: ${REJECTED[got.status]}${got.status === 'bad-spi' ? '' : ` (association ${got.spi})`}`);
      return null;
    }
    if (!this.lost && !this.pending) { this.strange = null; this.repairs = 0; this.doubt = null; this.told = false; }
    this.downlink.set(vc, got.spi);
    const clear = frame.slice();
    clear.set(got.data, start);
    return clear;
  }
  clear(vc: number) { this.reject(`down clear ${vc}`, `The ground rejected a telemetry frame on virtual channel ${vc}: that channel has no protection, so anybody could have sent it`); }
  report(ocf: Uint8Array, clear: boolean): boolean {
    if (!isFsr(ocf)) return false;
    let value: FrameSecurityReport;
    try { value = decodeFsr(ocf); } catch { return true; }
    const why = value.badMac ? REJECTED['bad-mac'] : value.badSequence ? REJECTED['bad-sequence'] : value.badSa ? REJECTED['bad-spi'] : null;
    if (clear) {
      // Anybody can send this one. It is worth a hint only while no frame passes with the keys, so that no real report can come.
      if ((why || value.alarm) && !this.toldUnverified && (this.strange ?? 0) >= STRANGE_FRAMES) {
        this.toldUnverified = true;
        this.o.report('frame_rejected', 'caution', 'Not verified: a report without protection says that the spacecraft rejects command frames. Anybody could have sent it');
      }
      return true;
    }
    const last = this.fsr?.value;
    const isNew = !last || last.lastSpi !== value.lastSpi || last.lastSequence !== value.lastSequence || last.badMac !== value.badMac || last.badSequence !== value.badSequence || last.badSa !== value.badSa;
    // A good frame that came after the last report has a number of this run, so the craft is past the numbers that were left out.
    if (last && isNew && !why) this.skipped.delete(value.lastSpi);
    // Without the numbers of the frame, so that repeats join one row of the log. The view has them.
    if (why && isNew) this.reject(`up ${why}`, `The spacecraft rejected a command frame: ${why}`);
    else if (value.alarm && !last?.alarm) this.reject('alarm', 'The spacecraft reports a security alarm: it rejected one or more command frames');
    if (this.isForeign(value, isNew, !why)) this.reject(`foreign ${value.lastSpi} ${value.lastSequence}`,
      `The spacecraft accepted a command frame that this ground did not send: its number for association ${value.lastSpi} is not one that was used here. Somebody else may have the key`, 'unknown_sender');
    this.fsr = { at: this.o.clock(), value };
    return true;
  }
  /** The security header of a command frame: the association in 2 octets, then the number in 4. */
  private noteSent(securityHeader: Uint8Array) {
    const spi = (securityHeader[0] << 8) | securityHeader[1], numbers = this.sent.get(spi) ?? [];
    numbers.push(securityHeader[5]);
    if (numbers.length > SENT_KEPT) numbers.shift();
    this.sent.set(spi, numbers);
  }
  /**
   * Whether the report shows a frame that the craft accepted and this ground did not send. The report is about the last frame on board, whatever
   * its association, so after the baseline each change in it comes from a new frame, and the number of a frame of this ground is in `sent`.
   * How far a number is ahead says nothing: starts of the server leave numbers out, and lost frames use them up.
   *
   * The baseline is the first report after a start of the server, a connection or a resynchronization. A craft that restarts connects again and
   * says hello, so it gets a new baseline too. The flight program then reports association 0 with number 0 until the next frame, because it stores
   * the numbers of the associations but not its last report. A craft that stores the report, or goes back to an older one, is covered as well.
   * A new, started or renumbered association needs none: that changes no report before a frame uses it, and that frame is in `sent`.
   *
   * What it can not see: a foreign frame with low 8 bits that this ground also used and that wait for a report, for example one exactly 256 after
   * such a number or after the last reported one; one that is followed by another frame before the next report; and one before the baseline.
   */
  private isForeign(value: FrameSecurityReport, isNew: boolean, accepted: boolean): boolean {
    // A ground that lost its own numbers can not judge those of the craft, and during a resynchronization both change.
    if (this.lost || this.pending) { this.baseline = false; return false; }
    // Association 0 does not exist: no frame came since the craft started.
    const known = this.baseline && value.lastSpi !== 0;
    this.baseline = true;
    if (!accepted) return false;
    const numbers = this.sent.get(value.lastSpi) ?? [], at = numbers.indexOf(value.lastSequence);
    // The baseline may be an old number that looks like a new one still on its way, so it settles nothing.
    if (known && isNew && at >= 0) numbers.splice(0, at + 1);
    return known && isNew && at < 0;
  }
  /** The craft's report, or null when none came on this connection within this time. */
  currentReport(maxAgeMs: number): FrameSecurityReport | null {
    return this.baseline && this.fsr && this.o.clock() - this.fsr.at <= maxAgeMs ? this.fsr.value : null;
  }
  /** Commands, SAFE and telemetry each have an association that works on both sides, as far as the ground knows. */
  get associationsOk(): boolean {
    const heard = this.downlink.get(0);
    const works = (channel: Channel, spi: number | null | undefined) => spi !== null && spi !== undefined && this.sas.operationalFor(channel).includes(spi) && this.craft.get(spi) === 'operational';
    return !this.lost && !this.pending && works(this.down(0), heard)
      && [this.up(UP.sequenced, MAP.commands), this.up(UP.expedited, MAP.commands)].every((channel) => works(channel, this.sas.sendingSa(channel)));
  }
  private reject(key: string, text: string, kind: 'frame_rejected' | 'unknown_sender' = 'frame_rejected') {
    const now = this.o.clock(), before = this.rejected.get(key);
    if (before !== undefined && now - before < REJECT_QUIET_MS) return;
    this.rejected.set(key, now);
    this.o.report(kind, 'caution', text);
  }

  // ---------- procedures ----------
  /** The channel an association serves. Associations made later follow the plan: the last digit of the SPI names the channel. */
  private home(spi: number): Channel | null { return this.plan.find((p) => p.channels.length && p.spi % STANDBY_OFFSET === spi % STANDBY_OFFSET)?.channels[0] ?? null; }
  private inUse(channel: Channel): number | null {
    if (channel.link === 'tc') return this.sas.sendingSa(channel);
    const operational = this.sas.operationalFor(channel), heard = this.downlink.get(channel.vcid);
    return heard !== undefined && operational.includes(heard) ? heard : operational[0] ?? null;
  }
  /**
   * Channels that must keep an association on both sides: SAFE has to work always, and without the other two no key procedure
   * can be sent or confirmed, so a mistake there could not be put right.
   */
  private vital(): { channel: Channel; why: string }[] {
    return [
      { channel: this.up(UP.expedited, MAP.commands), why: 'SAFE could not go out any more' },
      { channel: this.up(UP.sequenced, MAP.security), why: 'the key procedures themselves use it' },
      { channel: this.down(0), why: 'the answers of the spacecraft come through it' },
    ];
  }
  /** Why these associations may not stop working, or null. */
  private guard(lost: readonly number[]): string | null {
    for (const { channel, why } of this.vital()) {
      const working = this.sas.operationalFor(channel);
      if (!working.some((spi) => lost.includes(spi))) continue;
      const left = working.filter((spi) => !lost.includes(spi) && this.craft.get(spi) === 'operational');
      if (!left.length) return `no other association is known to work on that channel on both sides, and ${why}`;
      // Switch before the change: this PDU may travel on the same channel.
      if (channel.link === 'tc' && lost.includes(this.sas.sendingSa(channel) ?? -1)) this.sas.sendWith(channel, left[0]);
    }
    return null;
  }

  /** Starts a procedure. Returns why not, or null when it runs; its course is in the view. */
  start(name: LinkProcedure, args: LinkProcedureArgs, by: string): string | null {
    if (!PROCEDURES.has(name) || !validArgs(args)) return 'bad arguments';
    if (this.run) return `${this.run.procedure.name} is still running`;
    let steps: Step[] | string;
    try { steps = name === 'change-key' ? this.changeKey(args) : this.steps(name, args); }
    catch (e) { if (e instanceof SecurityError) return e.message; throw e; }
    if (typeof steps === 'string') return steps;
    if (name !== 'use-sa') { const refused = this.o.uplink.refusal(); if (refused) return refused; }
    const procedure: Procedure = { id: this.nextId++, name, atMs: this.o.now(), state: 'waiting', detail: '' };
    const run: Run = { procedure, steps, at: 0, token: 0, deadlineMs: 0, result: '' };
    this.run = run;
    const refused = this.step();
    // A first step that was refused changed nothing, so it is an answer to the console and not a procedure.
    if (refused) { this.run = null; return refused; }
    this.procedures.push(procedure);
    this.procedures = this.procedures.slice(-HISTORY);
    if (procedure.state === 'waiting') this.o.report('link_security', 'info', `${name} started by ${by}${args.spi !== undefined ? `, association ${args.spi}` : ''}${args.keyIds ? `, keys ${args.keyIds.join(', ')}` : args.keyId !== undefined ? `, key ${args.keyId}` : ''}`);
    this.o.save();
    return null;
  }

  /** Runs the present step. Returns why it was refused. */
  private step(): string | null {
    const run = this.run!, step = run.steps[run.at], token = ++this.token;
    run.token = token;
    run.deadlineMs = this.o.clock() + NO_RESPONSE_MS;
    run.procedure.detail = run.steps.length > 1 ? `step ${run.at + 1} of ${run.steps.length}: ${step.name}` : 'sent';
    let pdu: Uint8Array | null;
    try {
      const refused = step.local ? null : this.o.uplink.refusal();
      if (refused) return refused;
      pdu = step.make();
    } catch (e) { if (e instanceof SecurityError) return e.message; throw e; }
    if (step.change) this.unconfirmed.add(step.change);
    this.o.save();
    if (!pdu) { this.stepDone(token, step.local ?? ''); return null; }
    const data = encodeSpacePacket({ type: 1, secondaryHeader: false, apid: PROCEDURE_APID, sequenceFlags: 3, sequenceCount: this.packetCount, data: pdu });
    this.packetCount = (this.packetCount + 1) % 0x4000;
    const refused = this.o.uplink.send({
      data, mapId: MAP.security, deadlineMs: run.deadlineMs, commandId: null,
      outcome: (outcome, reason) => {
        if (outcome === 'confirmed' && !step.check) this.stepDone(token, 'delivered; the spacecraft has no reply for this');
        else if (outcome === 'unknown' || outcome === 'not-sent') this.fail(token, reason ?? 'outcome unknown');
      },
    });
    if (refused) this.fail(token, refused);
    return null;
  }
  private stepDone(token: number, result: string) {
    const { run } = this;
    if (!run || run.token !== token) return;
    const { change } = run.steps[run.at];
    if (change) this.unconfirmed.delete(change);
    if (result) run.result = result;
    if (++run.at < run.steps.length) {
      const refused = this.step();
      if (refused) this.fail(this.token, refused);
      return;
    }
    this.run = null;
    Object.assign(run.procedure, { state: 'done', detail: run.result || 'done' });
    this.o.report('link_security', 'info', `${run.procedure.name} done: ${run.procedure.detail}`);
    this.o.save();
  }
  private fail(token: number, reason: string) {
    const { run } = this;
    if (!run || run.token !== token) return;
    this.run = null;
    const where = run.steps.length > 1 ? `stopped at step ${run.at + 1} of ${run.steps.length} (${run.steps[run.at].name}): ` : '';
    Object.assign(run.procedure, { state: 'failed', detail: `${where}${reason}` });
    this.o.report('link_security', 'caution', `${run.procedure.name} failed: ${run.procedure.detail}`);
    this.o.save();
  }
  tick() {
    if (this.pending && this.o.clock() >= this.pending.deadlineMs) this.endReset('the spacecraft did not answer');
    if (this.run && this.o.clock() >= this.run.deadlineMs) this.fail(this.run.token, 'no reply from the spacecraft, outcome unknown');
  }

  /** A telemetry packet with the procedure APID. Anything that is no awaited reply is ignored. */
  receive(packet: Uint8Array) {
    let reply: EpReply;
    try {
      const { data, secondaryHeader } = decodeSpacePacket(packet);
      reply = this.initiator.receive(secondaryHeader ? data.subarray(TM_SECONDARY_HEADER) : data);
    }
    catch (e) {
      if (e instanceof SecurityError) { this.reject('reply', `The ground ignored a key procedure reply: ${e.message}`); return; }
      throw e;
    }
    this.learn(reply);
    const { run } = this;
    const got = run?.steps[run.at].check?.(reply);
    if (run && got) { if (got.ok) this.stepDone(run.token, got.text); else this.fail(run.token, got.text); }
    this.o.save();
  }
  private learn(reply: EpReply) {
    if (reply.kind === 'sa-status-reply') this.craft.set(reply.spi, reply.state);
    if (reply.kind === 'key-inventory-reply') for (const k of reply.keys) this.craftKeys.set(k.keyId, k.state);
    if (reply.kind === 'verify-keys-reply') for (const k of reply.keys) if (k.ok) { this.verified.set(k.keyId, this.o.now()); this.craftKeys.set(k.keyId, 'active'); }
  }

  /** Sends a change; one that the craft may have missed goes out again without a second change here. */
  private change(command: EpCommand, lost: readonly number[] = []): Step {
    const key = JSON.stringify(command, (_, v) => (typeof v === 'bigint' ? String(v) : v));
    return {
      name: command.kind, change: key, check: null,
      make: () => {
        const repeat = this.unconfirmed.has(key), refused = repeat ? null : this.guard(lost);
        if (refused) throw new SecurityError('NO_SA', refused);
        const pdu = this.initiator.send(command, { repeat });
        if ('spi' in command) this.craft.set(command.spi, null);
        return pdu;
      },
    };
  }
  private ask(command: EpCommand, check: Check): Step { return { name: command.kind, make: () => this.initiator.send(command), check }; }
  private saStatus(spi: number, wanted?: SaState): Step {
    return this.ask({ kind: 'sa-status', link: this.home(spi)!.link, spi }, (r) => (r.kind !== 'sa-status-reply' || r.spi !== spi ? undefined
      : { ok: !wanted || r.state === wanted, text: `the spacecraft reports association ${spi} as ${r.state === 'null' ? 'not existing' : r.state}` }));
  }
  private verify(ids: readonly number[]): Step {
    return {
      name: 'verify-keys', make: () => this.initiator.verifyKeys(ids),
      check: (r) => {
        if (r.kind !== 'verify-keys-reply') return undefined;
        const bad = r.keys.filter((k) => !k.ok).map((k) => k.keyId);
        return { ok: !bad.length, text: bad.length ? `the spacecraft did not prove key ${bad.join(', ')}` : `the spacecraft proved key ${ids.join(', ')}` };
      },
    };
  }

  /** One procedure, with the question that shows its result where the book gives it no reply. */
  private steps(name: Exclude<LinkProcedure, 'change-key'>, a: LinkProcedureArgs): Step[] | string {
    const { spi, keyIds } = a;
    switch (name) {
      case 'otar': {
        const master = a.masterKeyId ?? DEFAULT_MASTER_KEY;
        if (!keyIds || !whole(master, 0, 127)) return 'bad arguments';
        return [{ name, make: () => { const pdu = this.initiator.otar(master, keyIds); for (const id of keyIds) this.verified.delete(id); return pdu; }, check: null }];
      }
      case 'destroy-keys': case 'key-inventory': return 'the spacecraft does not support this procedure';
      case 'activate-keys': case 'deactivate-keys': {
        if (!keyIds) return 'bad arguments';
        const lost = name === 'activate-keys' ? [] : this.sas.list().filter((s) => s.keyId !== null && keyIds.includes(s.keyId)).map((s) => s.spi);
        return [this.change({ kind: name, keyIds }, lost), ...(name === 'activate-keys' ? [this.verify(keyIds)] : [])];
      }
      case 'verify-keys': return keyIds ? [this.verify(keyIds)] : 'bad arguments';
      case 'ping': return [this.ask({ kind: 'ping' }, (r) => (r.kind === 'ping-reply' ? { ok: true, text: 'the spacecraft answered' } : undefined))];
      case 'log-status': return [this.ask({ kind: 'log-status' }, (r) => (r.kind === 'log-status-reply' ? { ok: true, text: `${r.events} events in the log on board, room for ${r.space}` } : undefined))];
      case 'erase-log': return [this.ask({ kind: 'erase-log' }, (r) => (r.kind === 'erase-log-reply' ? { ok: true, text: `the log on board has ${r.events} events` } : undefined))];
      case 'dump-log': return [this.ask({ kind: 'dump-log' }, (r) => (r.kind === 'dump-log-reply'
        ? { ok: true, text: r.events.length ? `${r.events.length} events, the latest: ${r.events.slice(-8).map((e) => `${LOG_TAGS[e.tag] ?? `tag ${e.tag}`} (association ${e.spi}, number ${e.number})`).join('; ')}` : 'the log on board is empty' }
        : undefined))];
      case 'self-test': return [this.ask({ kind: 'self-test' }, (r) => (r.kind === 'self-test-reply' ? { ok: r.ok, text: r.ok ? 'the spacecraft passed its self-test' : 'the spacecraft failed its self-test' } : undefined))];
      case 'reset-alarm': return [{ name, make: () => this.initiator.send({ kind: 'reset-alarm' }), check: null }];
      default:
    }
    const home = whole(spi, 1, 65534) ? this.home(spi) : null;
    if (spi === undefined || !home) return 'bad arguments: there is no channel for this association';
    const { link } = home;
    switch (name) {
      case 'use-sa': {
        if (link === 'tm') return 'the spacecraft chooses the association of its downlink: it uses the newest one that was started';
        return [{
          name, check: null, local: `the ground sends with association ${spi}`, make: () => {
            if (!this.sas.operationalFor(home).includes(spi)) throw new SecurityError('SA_STATE', `association ${spi} is not operational here`);
            if (this.craft.get(spi) !== 'operational') throw new SecurityError('SA_STATE', `the spacecraft did not confirm that association ${spi} is started: ask for its status`);
            this.sas.sendWith(home, spi);
            return null;
          },
        }];
      }
      case 'sa-status': return [this.saStatus(spi)];
      case 'create-sa': {
        if (a.window !== undefined && !whole(a.window, 1, 0xffff_ffff)) return 'bad arguments';
        return [this.change({ kind: name, link, spi, counter: 0n, window: a.window ?? (link === 'tc' ? 1024 : 1_048_576) }), this.saStatus(spi, SA_AFTER[name])];
      }
      case 'rekey-sa': return whole(a.keyId, FIRST_SESSION_KEY, 0xffff) ? [this.change({ kind: name, link, spi, keyId: a.keyId, counter: 0n }), this.saStatus(spi, SA_AFTER[name])] : 'bad arguments';
      case 'start-sa': return [this.change({ kind: name, link, spi, channels: [home] }), this.saStatus(spi, SA_AFTER[name])];
      case 'stop-sa': case 'expire-sa': case 'delete-sa': return [this.change({ kind: name, link, spi }, [spi]), this.saStatus(spi, SA_AFTER[name])];
      case 'read-arsn': return [this.readNumber(spi, link)];
      case 'set-arsn': {
        if (!whole(a.counter, 0, 0xffff_ffff)) return 'bad arguments';
        if (link === 'tc' && a.counter >= HALF_OF_TC) return 'a number in the upper half of the range can not be made smaller again';
        if (this.servesSafe(home)) return SAFE_NUMBERS;
        if (sameChannel(home, this.up(UP.sequenced, MAP.security)) && this.sas.sendingSa(home) === spi) return 'this association carries the key procedures: a change of its number could not arrive';
        if (link === 'tm' && this.inUse(home) === spi) return 'the downlink uses this association: the ground would refuse its telemetry until the spacecraft follows';
        return [this.change({ kind: name, link, spi, counter: BigInt(a.counter) }), this.readNumber(spi, link)];
      }
      case 'set-arsn-window': if (this.servesSafe(home)) return SAFE_NUMBERS; return whole(a.window, 1, 0xffff_ffff) ? [this.change({ kind: name, link, spi, window: a.window })] : 'bad arguments';
      default: return 'bad arguments';
    }
  }
  private servesSafe(home: Channel): boolean { return sameChannel(home, this.up(UP.expedited, MAP.commands)); }
  private readNumber(spi: number, link: 'tc' | 'tm'): Step {
    return this.ask({ kind: 'read-arsn', link, spi }, (r) => (r.kind === 'read-arsn-reply' && r.spi === spi ? { ok: true, text: `the spacecraft has number ${r.counter} for association ${spi}` } : undefined));
  }

  /** A new key for one channel without a gap: the standby takes over before the old association stops. */
  private changeKey(a: LinkProcedureArgs): Step[] | string {
    const channel = whole(a.spi, 1, 65534) ? this.home(a.spi) : null;
    if (!channel) return 'bad arguments: name the association whose key has to change';
    const old = this.inUse(channel);
    if (old === null) return 'no association works on this channel';
    const list = this.sas.list();
    const standby = list.find((s) => s.spi !== old && s.link === channel.link && s.spi % STANDBY_OFFSET === old % STANDBY_OFFSET);
    if (!standby) return 'this channel has no standby association: create one first';
    const keyId = a.keyId ?? Math.max(...this.sas.keys.list().map((k) => k.id), FIRST_SESSION_KEY - 1) + 1;
    if (!whole(keyId, FIRST_SESSION_KEY, 0xffff)) return 'bad arguments';
    const { spi } = standby, { link } = channel, oldKey = list.find((s) => s.spi === old)!.keyId;
    const one = (name: Exclude<LinkProcedure, 'change-key'>, args: LinkProcedureArgs): Step[] => { const s = this.steps(name, args); if (typeof s === 'string') throw new SecurityError('MALFORMED', s); return s; };
    // An earlier try may have stopped half way. What the craft says about the stop does not matter as long as the expiry works.
    const cleanUp = standby.state === 'unkeyed' ? [] : [
      ...(standby.state === 'operational' ? [this.change({ kind: 'stop-sa', link, spi }, [spi])] : []), this.change({ kind: 'expire-sa', link, spi }), this.saStatus(spi, 'unkeyed'),
    ];
    for (const key of this.unconfirmed) if (key.includes(`"spi":${spi},`) || key.includes(`"spi":${spi}}`)) this.unconfirmed.delete(key);
    return [
      ...cleanUp,
      ...one('otar', { masterKeyId: a.masterKeyId, keyIds: [keyId] }), ...one('activate-keys', { keyIds: [keyId] }),
      ...one('rekey-sa', { spi, keyId }), ...one('start-sa', { spi }), ...(link === 'tc' ? one('use-sa', { spi }) : []),
      ...one('stop-sa', { spi: old }), ...one('expire-sa', { spi: old }),
      ...(oldKey === null ? [] : one('deactivate-keys', { keyIds: [oldKey] })),
      { name: 'end', check: null, local: `${label(channel)} uses association ${spi} with key ${keyId}${oldKey === null ? '' : `; key ${oldKey} was sent for deactivation, which the spacecraft does not confirm`}`, make: () => null },
    ];
  }

  // ---------- resynchronization ----------
  /** Makes new keys for every association and returns the message for the craft. The ground takes them when the craft says that it has them. */
  reset(reason: string, automatic = false): LinkResetMessage {
    this.endReset('another one started');
    this.repairs = automatic ? this.repairs + 1 : 0;
    const { ground, craft } = resynchronize({ file: this.o.file, plan: this.plan, oldKeys: [this.sas.keys], random: this.o.random });
    this.pending = { sas: ground, reason, deadlineMs: this.o.clock() + RESET_WAIT_MS };
    this.strange = null;
    return { type: 'link_reset', keys: JSON.parse(exportSecretKeyFile(craft.keys)), tcNumbersFrom: Object.fromEntries(this.uplinkSpis().map((spi) => [spi, Number(craft.counter(spi)) + 1])) };
  }
  private uplinkSpis(): number[] { return this.plan.flatMap((p) => (p.link === 'tc' ? [p.spi] : [])); }
  /** The craft's answer, with the first number it takes on each uplink SPI, standby ones too. Returns whether anybody waited for it. */
  resetAnswer(answer: { ok?: unknown; reason?: unknown; tcNumbersFrom?: unknown }): boolean {
    if (!this.pending) return false;
    if (answer.ok !== true) {
      this.endReset(`the spacecraft refused: ${typeof answer.reason === 'string' ? plain(answer.reason) : 'no reason given'}`, false);
      return true;
    }
    const from = (answer.tcNumbersFrom ?? {}) as Record<string, unknown>, first = this.uplinkSpis().map((spi) => [spi, from[spi]] as const);
    if (!first.every((f): f is readonly [number, number] => whole(f[1], 1, HALF_OF_TC - 1))) { this.endReset('the answer of the spacecraft has no usable numbers'); return true; }
    const { sas } = this.pending;
    for (const [spi, number] of first) if (BigInt(number) - 1n > sas.counter(spi)) sas.setCounter(spi, BigInt(number) - 1n);
    this.sas = sas;
    this.initiator = new EpInitiator(sas, { random: this.o.random });
    this.craft = new Map(this.planned());
    for (const old of [this.craftKeys, this.verified, this.unconfirmed, this.downlink, this.rejected, this.skipped, this.sent]) old.clear();
    this.baseline = false;
    this.firstKeys = markOf(this.o.file);
    this.procedures = []; this.run = null; this.fsr = null;
    this.lost = false; this.fresh = false;
    this.endReset(null);
    return true;
  }
  /** `unsure`: the craft may have changed to the new keys. */
  private endReset(problem: string | null, unsure = problem !== null) {
    const { pending } = this;
    if (!pending) return;
    this.pending = null;
    this.baseline = false;
    this.doubt = unsure ? pending.sas : null;
    this.strange = 0;
    if (!problem) this.o.save();
    this.o.resetEnded(problem, pending.reason);
  }

  // ---------- state ----------
  /** SECRET: a copy of the key that this association works with, or null. Only for Ground.linkTrafficKey. */
  trafficKey(spi: number): { keyId: number; key: Uint8Array } | null {
    const sa = this.sas.list().find((s) => s.spi === spi);
    if (!sa || sa.state !== 'operational' || sa.keyId === null) return null;
    const { keyId } = sa;
    if (this.sas.keys.list().find((k) => k.id === keyId)?.state !== 'active') return null;
    return { keyId, key: this.sas.keys.use(keyId, ['active'], (bytes) => bytes.slice()) };
  }
  /** SECRET: it has fingerprints of the keys. */
  snapshot(): LinkSecuritySaved {
    return { version: 1, sas: this.sas.snapshot(), craft: [...this.craft], craftKeys: [...this.craftKeys], verified: [...this.verified], unconfirmed: [...this.unconfirmed], skipped: [...this.skipped], firstKeys: this.firstKeys, lost: this.lost };
  }
  /** SECRET: the text of the key file. */
  keyText(): string { return exportSecretKeyFile(this.sas.keys); }

  view(): LinkSecurityView {
    const now = this.o.clock(), list = this.sas.list(), keys = this.sas.keys.list();
    const working = new Set(this.plan.flatMap((p) => p.channels.map((c) => this.inUse(c))));
    return {
      ...(this.problem ?? this.mismatch ? { problem: this.problem ?? this.mismatch! } : {}),
      trainingKeys: keys.some((k) => k.publicTraining && k.state !== 'destroyed'),
      fsr: this.fsr && {
        ageMs: now - this.fsr.at, alarm: this.fsr.value.alarm, badSequence: this.fsr.value.badSequence, badMac: this.fsr.value.badMac, badSa: this.fsr.value.badSa,
        lastSpi: this.fsr.value.lastSpi, sequence: this.fsr.value.lastSequence,
      },
      associations: list.flatMap((s) => {
        if (s.state === 'null') return [];
        const home = this.home(s.spi), used = home && this.inUse(home), inUse = working.has(s.spi);
        return [{
          spi: s.spi, service: s.link === 'tc' ? 'authentication' as const : 'authenticated encryption' as const, channel: home ? label(home) : '', state: s.state, keyId: s.keyId,
          sequence: Math.max(0, Number(s.counter)), window: s.window, inUse, craftStarted: this.craft.get(s.spi) === 'operational', standbyFor: inUse ? null : used,
        }];
      }),
      keys: keys.map((k) => ({
        id: k.id, kind: k.kind, state: k.state, craftState: this.craftKeys.get(k.id) ?? null, verifiedAtMs: this.verified.get(k.id) ?? null, usedBy: this.sas.holders(k.id),
      })),
      procedures: this.procedures.slice(-20).map((p) => ({ ...p })),
    };
  }
}

const SAFE_NUMBERS = 'the spacecraft refuses this for every association that carries SAFE';
/** Text from the craft for the instructor: short, and without anything that could be a key. */
const plain = (text: string): string => text.replace(/[^ -~]/g, ' ').replace(/[0-9a-z+/=]{24,}/gi, '...').slice(0, 120);
/** Null when keys and numbers do not fit together. The error is not passed on: it can quote the file. */
export function restore(saved: { state: LinkSecuritySaved; keys: string }): SaTable | null {
  try { return SaTable.restore(saved.state.sas, KeyStore.fromFile(KeyFile.parse(saved.keys))); } catch { return null; }
}
/** The state for a start after a server that did not stop in order: its last frames may have numbers that are not in the file. Null when it can not be used. */
export function skipNumbers(saved: { state: LinkSecuritySaved; keys: string }, older: boolean): LinkSecuritySaved | null {
  const sas = restore(saved), skipped = new Map(saved.state.skipped);
  if (!sas) return null;
  for (const { spi, link, state } of sas.list()) {
    if (link !== 'tc' || state !== 'operational') continue;
    const before = skipped.get(spi) ?? 0, skip = Math.min(older ? OLDER_SKIP : before < FEW_FROM ? RESTART_SKIP : FEW_SKIP, MAX_SKIPPED - before);
    if (sas.counter(spi) >= BigInt(HALF_OF_TC)) continue;
    for (let i = 0; i < skip; i++) sas.takeNext(spi);
    skipped.set(spi, before + skip);
  }
  return { ...saved.state, sas: sas.snapshot(), skipped: [...skipped] };
}
/** One-way: it tells whether two files have the same keys. */
export function markOf(file: KeyFile): string {
  const keys = KeyStore.fromFile(file);
  return createHash('sha256').update(keys.list().map((k) => `${k.id} ${keys.fingerprint(k.id)}`).sort().join()).digest('hex');
}
const LOG_TAGS: Readonly<Record<number, string>> = { 1: 'wrong association', 2: 'wrong authentication code', 3: 'wrong sequence number', 4: 'procedure refused' };
const label = (c: Channel): string => (c.link === 'tc' ? `up VC ${c.vcid} MAP ${c.mapId}` : `down VC ${c.vcid}`);
