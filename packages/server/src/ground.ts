import { randomBytes } from '@klgs/host/crypto';
import { appendFileSync, closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from '@klgs/host/fs';
import { basename, join } from '@klgs/host/path';
import dictionary from '@klgs/mission-klsat/protocol/dictionary.json';
import {
  CodecError, APID, OPCODE, OPCODE_NAMES, crc32, decode, fromHex, decodeFilePdu, encodeFilePdu, isFilePdu, toHex,
} from '@klgs/mission-klsat/codec';
import { apidName } from '@klgs/mission-klsat/layout';
import type { Command, Gps, Housekeeping, ImageChunk, ImageListEntry, Packet, Verification } from '@klgs/mission-klsat/codec';
import { DEFAULT_POWER, buildDemoSchedule, buildEnduranceSchedule, timerFixtureSchedule, DEFAULT_STATION, FIRST_SITE_ID, KLSAT_TLE, passConflicts } from '@klgs/passes';
import type { DemoResult, Schedule, ScheduleMeta, Station } from '@klgs/passes';
import type {
  Band, ChannelFull, ChannelView, ClientMessage, CommandRecord, HistoryPoint, ImageInfo, ImageListStatus, InstructorView, Role,
  DeviceView, GpsView, Snapshot, TargetId, View, ConsolePosition, PositionId, GoStatus,
  CraftIdentity,
} from '@klgs/mission/api';
import { GoBoard, POSITIONS, authorityRefusal, mayHoldCommands, mayOperateStation, onlyObserves } from '@klgs/mission/positions';
import { STATION_FAULTS, STATION_SWITCHES } from '@klgs/station/types';
import { CommandIds, Commanding, operatorAudit } from '@klgs/mission/commanding';
import { SecurityLog, attemptReport, offPlanReport, queueReport, seesSecurity } from '@klgs/mission/security';
import type { SecurityReport } from '@klgs/mission/security';
import { CommandQueue } from '@klgs/mission/commandQueue';
import { Incidents } from '@klgs/mission/incidents';
import { Findings } from '@klgs/mission/findings';
import type { QueueSnapshot } from '@klgs/mission/commandQueue';
import type { CommandingSnapshot, CommandLink, CommandOptions, LinkMode, Resend } from '@klgs/mission/commanding';
import { INSTRUCTOR_OPS, KLSAT_COMMANDS, verificationReport } from '@klgs/mission-klsat/commands';
import { TargetTelemetry } from '@klgs/mission/telemetry';
import { KLSAT_TELEMETRY, autonomyOf, equipmentOf, enumName as name, sensorSources, thermalOf } from '@klgs/mission-klsat/telemetry';
import type { TelemetryKind } from '@klgs/mission-klsat/telemetry';
import { TokenStore } from './pairing';
import type { CommandNetwork, NetworkFactory } from './commandNetwork';
import { PassPlans, scheduleWindows } from './passPlans';
import type { Pass, PassPlansSnapshot } from './passPlans';
import { ImageCache } from '@klgs/payload/imageCache';
import { AttitudeResolver } from './attitudeResolver';
import { HistoryStore, channelCatalog, ingestFile } from './history';
import { planResume, readEventsSync } from './resume';
import type { ResumePlan } from './resume';
import { writeRunFile } from './runFile';
import { LISTEN_S, answerContact, noHold, procedureHold, releaseHold, setHold } from './hold';
import type { HoldResult, HoldState } from './hold';
import type { RunFile, SentRecord, SentTarget } from './runFile';
import type { Appended } from './history';
import genericDevice from '@klgs/mission-klsat/profiles/devices/generic.json';
import nexus5Device from '@klgs/mission-klsat/profiles/devices/lg-nexus-5.json';
import simulatorDevice from '@klgs/mission-klsat/profiles/devices/simulator.json';
import systemsProfile from '@klgs/mission-klsat/profiles/spacecraft/klsat-1/systems.json';
import { parseCraftRadio } from '@klgs/space-link';
import type { CraftRadio, Relay } from '@klgs/space-link';
import { missionTimeMs, orbitDirections } from './directions';
import type { PositionSample } from './directions';
import { missingRanges } from './imageRanges';
import { PictureFiles } from './pictureFiles';
import type { ArrivedPicture, FileTarget } from './pictureFiles';
import { PlaybackAck } from './playbackAck';
import { NO_RESPONSE_MS } from '@klgs/mission/systems/timeline';
import type { DishPlanView, LinkProcedureArgs, SpaceLinkView } from '@klgs/mission/api';
import { trainingKeyFileFor } from '@klgs/link-security';
import type { KeyFile } from '@klgs/link-security';
import { LINK_FOLDER, LinkStore, linkFileName } from './linkFile';
import type { LinkCopy, LinkSaved } from './linkFile';
import { namedKeys } from './linkKeys';
import type { LinkKeySets } from './linkKeys';
import { LinkSecurity, PROCEDURE_APID, markOf, restore } from './linkSecurity';
import { MAP, SpaceLink, isCadu, filterCadus, tellCltu } from './spaceLink';
import type { CaduFilter, CltuListener, LinkOutcome } from './spaceLink';
import type { LinkDirection } from './radioLink';
import { GroundSites } from './groundSites';
import { RadioLink, joinContacts } from './radioLink';
import { TrackingRecorder } from './trackingRecorder';
import { MarginLog } from './marginLog';
import { MissionClock } from './missionClock';
import type { ClockPart } from './missionClock';
import type { LinkMargin } from './marginLog';
import type { RadioSaved } from './radioLink';
import { ContactRecorder, DEFAULT_SHOWER, S_BAND_LEO_STATION } from '@klgs/station';
import type { GroundStationConfig } from '@klgs/station';
import type { ContactRecord, LinkPrediction, SiteDevice } from '@klgs/station';
import { InterfaceStats, classifyAddress } from '@klgs/mission/interfaces';
import { Replay } from './replay';
import type { ReplayHost } from './replay';
import { SysMonitor, buildEventLog } from '@klgs/mission/systems/limits';
import { checkProfiles, mergeLimits, parseDeviceProfile, parseOverride, resolveDevice, deviceFromHello } from '@klgs/mission/systems/devices';
import type { DeviceProfile, ResolvedDevice } from '@klgs/mission/systems/devices';
import { AckStore } from '@klgs/mission/systems/ack';
import { buildTimeline, commandText } from '@klgs/mission/systems/timeline';
import { PacketStore } from './packetStore';
import type { Limits, RowSample, RowSpec } from '@klgs/mission/systems/limits';
import { ProcedureRunner } from '@klgs/mission/procedures/runner';
import type { Telemetry } from '@klgs/mission/procedures/runner';
import { listReportSummaries, reportPath, storedReportHasSecurity } from '@klgs/mission/procedures/report';
import { SCHEDULE_ACK_MS, SESSION_ID, INSTRUCTOR_NAMES, aboutInstructor, clockReader } from './sessionData';
import { PROCEDURES } from '@klgs/mission-klsat/profiles/spacecraft/klsat-1/procedures/index';
import { FIELD_NAMES } from '@klgs/mission/procedures/define';
import { PROCEDURE_ENUMS } from '@klgs/mission-klsat/procedures';

const dict = dictionary as any;
/** What a plan has of a command. `chunks` says how much of a picture was still missing, and nobody planned that. */
const plannedPart = ({ name, args: { chunks: _, ...args } }: CommandRecord) => ({ name, args });
const hex32 = (v: number) => v.toString(16).padStart(8, '0');
/** A file that is complete under its name once this returns. */
function writeDurably(path: string, data: Uint8Array) {
  const tmp = `${path}.tmp`;
  try {
    writeFileSync(tmp, data);
    const fd = openSync(tmp, 'r+');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, path);
  } catch (e) {
    // Half a picture must not stay beside the pictures: the evidence export copies the folder.
    try { rmSync(tmp, { force: true }); } catch { /* the first error says more */ }
    throw e;
  }
}
/** Every file of profiles/devices in the mission package. They are imported, because a page has no folder to read. */
const DEVICES: DeviceProfile[] = [genericDevice, nexus5Device, simulatorDevice].map((d) => parseDeviceProfile(d));
checkProfiles(DEVICES);
const TARGETS: TargetId[] = ['sim', 'phone', 'bench', 'hackrf'];
/** The messages that act on the modeled ground station. */
type StationMessage = Extract<ClientMessage, { type: 'station_switch' | 'station_dish' | 'station_load' | 'station_select' | 'station_relay' | 'station_assign' | 'station_fault' | 'station_rain' }>;
const byTarget = <T>(create: (id: TargetId) => T): Record<TargetId, T> => ({
  sim: create('sim'), phone: create('phone'), replay: create('replay'), bench: create('bench'), hackrf: create('hackrf'),
});

export interface FlightLink { send(data: Uint8Array | string): void; close(code: number, reason: string): void }

export interface GroundOptions {
  station?: import('./station').StationPort;
  sessionsDir: string;
  schedulesDir: string;
  devToken?: string;
  port: number;
  hosts: string[];
  now?: () => number;
  /** Bit errors of the simulated radio path, 0 to 1 (default Math.random). */
  random?: () => number;
  /** Keys and challenges of the space link (default: the random source of the system). */
  randomBytes?: (size: number) => Uint8Array;
  /** The first keys of the space link (default: the public training keys). */
  linkKeyFile?: string;
  /** The same, read already. */
  linkKeys?: LinkKeySets;
  /** Milliseconds for the waits of the space link, which never go back (default: `now` if given, else the steady clock of the system). */
  clock?: () => number;
  /** frames older than this mark the operator view STALE (default 3000) */
  frameStaleMs?: number;
  autoListMinMs?: number;
  /** compute the demo schedule at start (default true); otherwise load the bundled file */
  liveSchedule?: boolean;
  ootkVersion: string;
  /** seconds the craft is held at each contact while a console is open; 0 releases it at once (KLSAT_LISTEN_S) */
  listenS?: number;
  /** start a fresh session even if current-run.json has an open schedule (KLSAT_NEW_SESSION=1) */
  newSession?: boolean;
  /** adopt a session that predates current-run.json (KLSAT_RESUME_SESSION=<id>) */
  resumeSession?: string;
  /** a schedule .json with its .meta.json beside it, in place of the demo schedule (KLSAT_SCHEDULE_FILE) */
  scheduleFile?: string;
  /** limits of the instructor, as JSON text (KLSAT_LIMITS_OVERRIDE) */
  limitsOverride?: string;
  /** send commands through a simulated ground network: `commandNetwork()` of commandNetwork.ts, which needs Node (default: none) */
  network?: NetworkFactory;
  /** more ground sites that follow the spacecraft and can take over its passes (default none) */
  furtherSites?: GroundSite[];
  /** relay spacecraft through which commands and telemetry can go (default none) */
  relays?: Relay[];
  /** orbits of spacecraft that do not fly the usual one, by the id that a craft gives in its hello */
  orbits?: Record<string, [string, string]>;
}

/** A ground site beside the first one. Its equipment is that of the first site unless the host says otherwise. */
export interface GroundSite { id: string; station: Station; config?: Readonly<GroundStationConfig> }

/** An image transfer without a new chunk for this long is over. */
const IMAGE_SILENCE_MS = 5000;
/** A security report older than this says nothing about now. The craft sends one with every second telemetry frame. */
const SECURITY_REPORT_MS = 30_000;
/** Events kept in memory: this many of the instructor's commands, and apart from them this many of everything else. */
const EVENTS_KEPT = 500;
type SessionEvent = InstructorView['events'][number] & { instructor?: boolean };
/** The newest events of each of the two, in their order. */
function recentEvents(events: SessionEvent[]): SessionEvent[] {
  const left = { true: EVENTS_KEPT, false: EVENTS_KEPT };
  return events.toReversed().filter((e) => left[`${!!e.instructor}`]-- > 0).reverse();
}
/** A time the instructor sets lies at most this far from today: the modeled orbit is not meant for more. */
const MAX_TIME_SHIFT_MS = 366 * 86_400_000;
const MAX_RATE = 60;
/** Real seconds. */
const EXTEND_BEFORE_S = 30;

/** Contacts in the view, which goes to every console several times a second. The run file has more. */
const CONTACTS_SHOWN = 10;

/** The passes of one target, and its clock: at `sentAtMs` in computer time the mission stood at `startUtcMs`. */
export interface PassRecord {
  startUtcMs: number;
  /** Mission seconds in one second. */
  rate: number;
  sentAtMs: number;
  /** Null while the spacecraft did not acknowledge the schedule. */
  ackAtMs: number | null;
  /** Mission time now. */
  nowMs: number;
  passes: Pass[];
  /**
   * The contacts that the station recorded since the upload, newest first, in mission time. One that was open at the upload is among them. Null
   * without a modeled radio link.
   */
  contacts: ContactRecord[] | null;
  /** When a move of the mission time replaced this schedule, on this computer. The passes are then those that had begun. Null: it runs now. */
  endedAtMs: number | null;
}
/** What is kept of a schedule that a move of the mission time replaced. */
export interface EarlierPasses extends PassRecord { endedAtMs: number }
/** Schedules kept for each target. Assumed: at rate 60 a time that somebody set is extended every 12 minutes, so this is a day. */
const EARLIER_KEPT = 120;

interface Assembly { chunkCount: number; totalLength: number; crc: number; chunks: Map<number, Uint8Array>; status: ImageInfo['status']; computed: number | null; detail: string; lastChunkAt: number; /** the same in time of `clock`, which waits use */ lastChunkClock?: number; /** when the missing chunks were asked for */ askedAt?: number }
interface TargetState {
  id: TargetId;
  link: FlightLink | null;
  hello: any | null;
  /** contact handshake: the HOLD setting and what was last sent */
  hold: HoldState;
  /** the craft announced it went to sleep (cleared by its next hello), and until when its radio is off */
  sleeping: boolean;
  radioOffUntilMs: number | null;
  /** Last values and their ages, link mode, contact and recorded frames (see mission/telemetry.ts). */
  tm: TargetTelemetry<Packet, TelemetryKind, 'housekeeping'>;
  positions: PositionSample[];
  faults: Set<number>;
  /** modeled radio path; null when every frame simply arrives */
  radio: RadioLink | null;
  /** The station of an earlier run, until the craft connects. */
  radioSaved?: RadioSaved;
  contacts: ContactRecorder;
  /** Transfer frames, COP-1 and frame security. Null for a craft that sends and takes bare packets. */
  space: { link: SpaceLink; security: LinkSecurity } | null;
  /** The craft of this connection uses frames. */
  framed: boolean;
  gaps: { startMs: number; endMs: number | null }[];
  assemblies: Map<number, Assembly>;
  imageList: Map<number, ImageListEntry>;
  scheduleSent: SentRecord | null;
  clockAnchor: { realMs: number; missionS: number } | null;
  overrides: Map<number, { value: number; expiresAtMs: number }>;
  /** Automatic LIST_IMAGES bookkeeping: the housekeeping state it was last sent for, and when. */
  autoListKey: string | null; autoListAtMs: number;
}

/** Mission clocks of two craft that differ by less than this many real seconds are the same: the reports of the craft arrive at different moments. Assumed. */
const SAME_TIME_S = 5;
const CONFLICTS_SHOWN = 10;
/** Longest time of a modeled station that a killed server loses. */
const STATION_SAVE_MS = 60_000;
/** How often the measured margin is kept, clock of the server. Assumed: a pass is some hundred samples. */
const MARGIN_SAMPLE_MS = 1000;
/** How old the saved numbers of the telemetry can be. A killed server accepts frames of this time a second time. */
const LINK_SAVE_MS = 1000;

const newTarget = (id: TargetId, tm: TargetState['tm']): TargetState => ({
  id, tm, link: null, hello: null, hold: noHold(), sleeping: false, radioOffUntilMs: null, positions: [], gaps: [],
  assemblies: new Map(), imageList: new Map(), scheduleSent: null, clockAnchor: null,
  overrides: new Map(), faults: new Set(), radio: null, contacts: new ContactRecorder(), space: null, framed: false, autoListKey: null, autoListAtMs: 0,
});

/** Where the ground reads the number behind one Systems row. */
type NumSrc = { kind: 'channel'; id: string } | { kind: 'series'; ids: string[]; norm: boolean } | { kind: 'frameAgeS' };
interface SysRowDef extends RowSpec { src: NumSrc; staleAfterMs: number }

/**
 * Rows of the Systems tab that have a number behind them, from profiles/spacecraft/klsat-1/systems.json.
 * Limits are layered: the craft profile, then [device] (the limits of the phone's device profile, keyed by mnemonic), then [override]
 * (env KLSAT_LIMITS_OVERRIDE, JSON keyed by mnemonic, the instructor's). A later layer replaces single fields of an earlier one.
 */
export function sysRowDefs(profile: any = systemsProfile, override: Record<string, Limits> = {}, device: Record<string, Limits> = {}): SysRowDef[] {
  const out: SysRowDef[] = [];
  for (const b of profile.blocks) {
    if (b.notModeled) continue;
    for (const v of b.values) {
      let src: NumSrc | null = null;
      if (v.num?.derived === 'frameAgeS' || v.bind.derived === 'frameAgeS') src = { kind: 'frameAgeS' };
      else if (v.num?.channels) src = { kind: 'series', ids: v.num.channels, norm: v.num.reduce === 'norm' };
      else if (v.bind.channel) src = { kind: 'channel', id: v.bind.channel };
      else if (v.bind.sensor !== undefined) { const ids = Array.isArray(v.bind.sensor) ? v.bind.sensor : [v.bind.sensor]; src = { kind: 'series', ids, norm: v.bind.reduce === 'norm' }; }
      if (!src) continue;
      const { limits, from } = mergeLimits(v.limits, device[v.mnemonic], override[v.mnemonic]);
      out.push({ mnemonic: v.mnemonic, blockId: b.id, blockLabel: b.label, label: v.label, unit: v.unit === '\u00b0C' ? 'degC' : v.unit ?? '', decimals: v.decimals ?? 1, limits, from, src, staleAfterMs: (v.staleAfterS ?? 5) * 1000 });
    }
  }
  return out;
}

export class Ground implements ReplayHost {
  readonly missionId: string;
  readonly missionDir: string;
  readonly tokens: TokenStore;
  readonly now: () => number;
  private readonly clock: () => number;
  readonly sessionsDir: string;
  autoSend = false;
  private t: Record<TargetId, TargetState> = byTarget((id) => newTarget(id, this.telemetryFor(id)));
  /** Latest packet and counters per APID, served to the Packets tab. */
  readonly packetStore = new PacketStore();
  /** Verified retrieved images and the last image list, per target; on disk, so they outlive sessions and restarts. */
  private imageCaches!: Record<TargetId, ImageCache>;
  private attResolver!: AttitudeResolver;
  private attBusy: Record<string, boolean> = {};
  private attRerun: Record<string, 'full' | 'retry' | undefined> = {};
  private attTimer: Record<string, ReturnType<typeof setTimeout> | undefined> = {};
  /** Confirmation of recorded frames, per target with a flight link. */
  private acksOut: Record<TargetId, PlaybackAck> = byTarget((id) => new PlaybackAck((json) => {
    const s = this.t[id];
    if (!s.link) return;
    if (s.radio?.passes('up') ?? true) s.link.send(json);
    this.ifaces.tx(id, json.length, false);
  }));
  private securityLog = new SecurityLog(() => this.now());
  private incidents = new Incidents(() => this.now());
  private findings = new Findings(() => this.now());
  /** Command log, refusal rules and sending, per target (see mission/commanding.ts). */
  private commanding: Record<TargetId, Commanding<Command>> = byTarget((id) => this.commandingFor(id));
  /** Commands that wait for contact (see mission/commandQueue.ts). */
  private queues: Record<SentTarget, CommandQueue<Command>> = { sim: this.queueFor('sim'), phone: this.queueFor('phone') };
  /** Command plans, per target (see passPlans.ts). */
  private plans: Record<SentTarget, PassPlans<Command>> = { sim: this.plansFor('sim'), phone: this.plansFor('phone') };
  private selected: TargetId | null = null;
  private frameStaleMs: number;
  private commandIds: CommandIds;
  private events: InstructorView['events'] = [];
  /** Replayed packets that answered the instructor when they were recorded. */
  private passedOver: ReadonlySet<Uint8Array> = new Set();
  private packets: InstructorView['packets'] = [];
  private schedule!: Schedule;
  private scheduleMeta!: ScheduleMeta;
  private scheduleSource = '';
  private pending: { schedule: Schedule; meta: ScheduleMeta } | null = null;
  private linkModeConfigured: LinkMode = 'MISSION';
  private lastExport: string | null = null;
  private notices: string[] = [];
  /** Pictures that come as files (pictureFiles.ts). */
  private files!: PictureFiles;
  private fileSeq = 0;
  /** Time series of every numeric channel of this session, built from received packets (see history.ts). */
  readonly history = new HistoryStore();
  /** What the station measured in each pass, also in tracking.jsonl of the session. */
  /** One for each target and ground site: two sites can have the same pass and measure different margins. */
  private readonly margins = new Map<string, MarginLog>();
  private readonly clocks = new Map<string, MissionClock>();
  /** What ties the time stamps in the history of a target to mission time. */
  clockParts(target: string): readonly ClockPart[] { return this.clocks.get(target)?.parts ?? []; }
  private earlier: Record<SentTarget, EarlierPasses[]> = { sim: [], phone: [] };
  private marginLog(target: 'sim' | 'phone', site: string): MarginLog {
    const key = `${target} ${site}`; let log = this.margins.get(key);
    if (!log) this.margins.set(key, log = new MarginLog());
    return log;
  }
  private marginsAtMs = -Infinity;
  readonly tracking = new TrackingRecorder((line) => this.append('tracking.jsonl', line));
  private appendListeners: ((target: TargetId, points: Appended[]) => void)[] = [];
  /** Systems tab: numeric rows, limit state, 10 minute trends (see systems/limits.ts). One monitor per target. */
  /** Device profiles (profiles/devices), the instructor's limit override, and per target the phone model in force and its effective rows. */
  private deviceProfiles: DeviceProfile[] = DEVICES;
  private readonly limitsOverride: Record<string, Limits>;
  private device: Record<TargetId, ResolvedDevice> = byTarget(() => resolveDevice(this.deviceProfiles, null));
  private sysDefs: Record<TargetId, SysRowDef[]>;
  private sysMon: Record<TargetId, SysMonitor>;
  /** Whole-link quiet state last logged: null until the first frame arrived. */
  private acks: Record<TargetId, AckStore> = byTarget(() => new AckStore());
  private sysQuiet: Record<TargetId, boolean | null> = byTarget(() => null);
  /** GO / NO-GO board per target and the time FLIGHT last polled it. */
  private boards: Record<TargetId, GoBoard> = byTarget(() => new GoBoard());
  private polledAt: Record<TargetId, number | null> = byTarget(() => null);
  /** Position of every connected console (the key is the console's socket). */
  private consolePos = new Map<object, ConsolePosition>();
  private consoleRole = new Map<object, Role>();
  readonly ifaces = new InterfaceStats(() => this.now(), apidName);
  /** Procedure runner: written procedures flown step by step (src/procedures). */
  readonly proc: ProcedureRunner;
  /** Replay: points collected while a burst of packets is fed (one append notification at the end). */
  private bulk: Appended[] | null = null;
  /** Consoles that view the replay target. Every other console keeps its live target; the global selected target is not touched by a replay. */
  private replayViewers = new Set<object>();
  readonly replay: Replay;

  constructor(private opts: GroundOptions) {
    this.linkKeys = opts.linkKeys ?? namedKeys(opts.linkKeyFile);
    this.now = opts.now ?? Date.now;
    this.startedAtMs = this.now();
    this.limitsOverride = parseOverride(opts.limitsOverride);
    this.sysDefs = byTarget((id) => this.defsFor(id));
    this.sysMon = byTarget((id) => new SysMonitor(this.sysDefs[id]));
    this.clock = opts.clock ?? opts.now ?? (() => Math.round(performance.now()));
    this.sessionsDir = opts.sessionsDir;
    this.frameStaleMs = opts.frameStaleMs ?? 3000;
    this.tokens = new TokenStore(opts.devToken, 10 * 60_000, this.now);
    const d = new Date(this.now());
    const ymd = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
    mkdirSync(opts.sessionsDir, { recursive: true });
    this.resumePlan = planResume({ sessionsDir: opts.sessionsDir, newSession: opts.newSession, resumeSession: opts.resumeSession, scheduleFile: opts.scheduleFile, nowMs: this.now() });
    const used = readdirSync(opts.sessionsDir).filter((n) => n.startsWith(`m-${ymd}-`)).length;
    this.missionId = this.resumePlan ? this.resumePlan.run.missionId : `m-${ymd}-${String(used + 1).padStart(2, '0')}`;
    this.missionDir = join(opts.sessionsDir, this.missionId);
    mkdirSync(join(this.missionDir, 'images'), { recursive: true });
    const cacheRoot = join(opts.sessionsDir, '_image-cache');
    this.imageCaches = byTarget(id => new ImageCache(id === 'replay' ? this.replayCacheRoot() : cacheRoot, id));
    if (opts.station) opts.station.onFrame = (id, hex) => this.downlink(id, hex);
    this.attResolver = new AttitudeResolver(opts.sessionsDir, this.missionId, this.history, join(cacheRoot, 'session-att-ranges.json'));
    for (const t of TARGETS) void this.resolveAttitudes(t);
    this.commandIds = new CommandIds(this.now());
    this.linkStore = new LinkStore(opts.sessionsDir);
    if (this.resumePlan) this.restoreRun(this.resumePlan);
    else {
      const s = this.initialSchedule();
      this.schedule = s.schedule; this.scheduleMeta = s.meta; this.scheduleSource = s.source;
    }
    this.files = new PictureFiles({
      dir: this.missionDir, now: () => this.now(), clock: () => this.clock(),
      event: (kind, target, detail) => this.event(kind, target, detail),
      contact: (id) => this.fileContact(this.t[id]),
      dataDelayMs: (id, octets) => this.t[id].radio?.pictureDelayMs(octets) ?? 0,
      canSend: (id) => { const { space } = this.t[id]; return !!space && !space.link.busy && !this.releases.has(id) && space.link.refusal() === null; },
      send: (id, pdu) => this.sendFilePdu(id, pdu),
      store: (id, picture) => this.storeFilePicture(this.t[id], picture),
      request: (id, imageId) => this.requestAgain(id, imageId),
    });
    this.writeMissionConfig();
    if (opts.network) this.network = opts.network({
      startMs: this.now(), onUplink: (id, bytes, link) => this.uplink(id, bytes, link),
      onRecord: (machine, r) => {
        this.append('bundles.jsonl', JSON.stringify({ machine, ...r }));
        if (r.action === 'dropped') this.event('bundle_dropped', undefined, { machine, reason: r.reason, source: r.bundle?.source, destination: r.bundle?.destination, sequence: r.bundle?.sequence });
      },
    });
    this.proc = this.makeProcedureRunner();
    this.replay = new Replay(this, opts.sessionsDir, this.missionId, this.now);
    if (this.resumePlan) {
      const sent = this.resumePlan.run.sent;
      this.event('server_resumed', undefined, {
        missionId: this.missionId, how: this.resumePlan.how,
        sent: Object.fromEntries(Object.entries(sent).map(([k, v]) => [k, { sentAtMs: v!.sentAtMs, ackAtMs: v!.ackAtMs }])), linkMode: this.linkModeConfigured,
      });
    } else this.event('mission_start', undefined, { missionId: this.missionId, scheduleSource: this.scheduleSource });
    this.saveRun();
  }

  // ---------- resume ----------
  private resumePlan: ResumePlan | null;
  /** true when this start continued an earlier session */
  get resumed(): boolean { return this.resumePlan !== null; }

  /** The schedule state of the earlier run, put back WITHOUT sending anything to the craft (a re-upload would reset its mission clock). */
  private restoreRun(plan: ResumePlan) {
    const r = plan.run;
    this.schedule = r.schedule; this.scheduleMeta = r.scheduleMeta; this.scheduleSource = r.scheduleSource; this.linkModeConfigured = r.linkMode;
    this.schedule.linkMode = r.linkMode;
    for (const id of ['sim', 'phone'] as const) {
      const rec = r.sent[id];
      if (!rec) continue;
      this.t[id].scheduleSent = { sentAtMs: rec.sentAtMs, ackAtMs: rec.ackAtMs, missionId: rec.missionId, schedule: rec.schedule, contactsBefore: rec.contactsBefore, siteContactsBefore: rec.siteContactsBefore, meta: rec.meta, runningSinceUtcMs: rec.runningSinceUtcMs };
      // The craft's mission clock started when it received the schedule; the first housekeeping packet after the reconnect replaces this estimate.
      this.t[id].clockAnchor = { realMs: rec.sentAtMs, missionS: 0 };
    }
    for (const id of ['sim', 'phone'] as const) { const h = r.hold?.[id]; if (h) this.t[id].hold = { armedS: h.armedS ?? null, untilMs: h.untilMs ?? null, procedure: !!h.procedure }; }
    for (const id of ['sim', 'phone'] as const) { this.t[id].radioSaved = r.stations?.[id]; this.t[id].contacts = new ContactRecorder(r.contacts?.[id]); }
    this.assignmentsSaved = r.assignments;
    for (const [key, saved] of Object.entries(r.margins ?? {})) this.margins.set(key, new MarginLog(saved));
    for (const id of ['sim', 'phone'] as const) this.earlier[id].push(...(r.earlier?.[id] ?? []));
    if (r.security) this.securityLog = new SecurityLog(() => this.now(), r.security);
    if (r.incidents) this.incidents = new Incidents(() => this.now(), r.incidents);
    if (r.findings) this.findings = new Findings(() => this.now(), r.findings);
    if (r.commands) {
      for (const id of TARGETS) { const saved = r.commands.targets[id]; if (saved) this.commanding[id] = this.commandingFor(id, saved); }
      this.commandIds.skipTo(r.commands.nextId);
    }
    for (const id of ['sim', 'phone'] as const) { this.queues[id] = this.queueFor(id, r.queues?.[id]); this.plans[id] = this.plansFor(id, r.plans?.[id]); }
    for (const { target, saved } of this.linkStore.all()) for (const commandId of saved.link.open)
      this.commanding[target].transported(commandId, 'unknown', 'not confirmed, outcome unknown: the server restarted');
    // the event log the consoles show: the last 500 events of the session
    const tracked = join(this.missionDir, 'tracking.jsonl');
    if (existsSync(tracked)) {
      const log = readFileSync(tracked, 'utf8');
      this.tracking.restore(log);
      // A line that a killed server left half written must not swallow the next one.
      if (log && !log.endsWith('\n')) this.append('tracking.jsonl', '');
    }
    this.events = readEventsSync(join(this.missionDir, 'events.jsonl')).filter((e) => e.target !== 'replay') as InstructorView['events'];
    this.events = recentEvents(this.events);
  }
  /** Refill the live history store from the session's packets.jsonl (resumed sessions only). Call before accepting connections. */
  async restoreHistory(): Promise<number> {
    if (!this.resumePlan) return 0;
    const clocks = await clockReader(this.sessionsDir, this.missionId);
    const n = await ingestFile(this.history, join(this.missionDir, 'packets.jsonl'), clocks.packet);
    for (const id of ['sim', 'phone'] as const) this.clocks.set(id, clocks.of(id));
    this.event('history_restored', undefined, { packets: n });
    return n;
  }
  /** The server stops: keep what arrived since the last save, such as verifications. */
  close() { this.files.close(); this.saveRun(); this.saveLinks(); this.linkStore.close(); }
  private saveRun() {
    const sent: RunFile['sent'] = {};
    for (const id of ['sim', 'phone'] as const) { const x = this.t[id].scheduleSent; if (x) sent[id] = { ...x }; }
    const prev = this.resumePlan?.run;
    const hold: RunFile['hold'] = {};
    for (const id of ['sim', 'phone'] as const) { const h = this.t[id].hold; if (h.armedS !== null || h.untilMs !== null) hold[id] = h; }
    const stations: RunFile['stations'] = {};
    for (const id of ['sim', 'phone'] as const) { const saved = this.t[id].radio?.snapshot() ?? this.withSites(this.t[id].radioSaved); if (saved) stations[id] = saved; }
    const assignments = this.sites?.assignments() ?? this.assignmentsSaved;
    const contacts = { sim: this.t.sim.contacts.snapshot(), phone: this.t.phone.contacts.snapshot() };
    this.savedAtMs = this.now();
    try {
      writeRunFile(this.sessionsDir, {
        version: 1, missionId: this.missionId, startedAtMs: prev?.startedAtMs ?? this.startedAtMs, updatedAtMs: this.now(), scheduleSource: this.scheduleSource,
        scheduleFile: this.opts.scheduleFile ?? prev?.scheduleFile ?? null, linkMode: this.linkModeConfigured,
        schedule: this.schedule, scheduleMeta: this.scheduleMeta, sent, hold,
        commands: { nextId: this.commandIds.upcoming, targets: Object.fromEntries(TARGETS.map((id) => [id, this.commanding[id].snapshot()])) },
        queues: { sim: this.queues.sim.snapshot(), phone: this.queues.phone.snapshot() },
        plans: { sim: this.plans.sim.snapshot(), phone: this.plans.phone.snapshot() },
        security: this.securityLog.snapshot(), incidents: this.incidents.snapshot(), findings: this.findings.snapshot(), stations, ...(assignments ? { assignments } : {}), contacts,
        margins: Object.fromEntries([...this.margins].map(([key, log]) => [key, log.snapshot()])), earlier: this.earlier,
      });
    } catch (e) { console.error(`run file write failed: ${(e as Error).message}`); }
  }
  private readonly startedAtMs: number;

  // ---------- schedule ----------
  private initialSchedule(): { schedule: Schedule; meta: ScheduleMeta; source: string } {
    // A schedule file replaces the demo schedule (endurance runs).
    const file = this.opts.scheduleFile;
    if (file) {
      const schedule = JSON.parse(readFileSync(file, 'utf8')) as Schedule;
      const meta = JSON.parse(readFileSync(file.replace(/\.json$/, '.meta.json'), 'utf8')) as ScheduleMeta;
      schedule.missionId = this.missionId;
      return { schedule, meta, source: `file ${basename(file)}` };
    }
    if (this.opts.liveSchedule !== false) {
      try {
        const r = buildDemoSchedule({ missionId: this.missionId, ...this.furtherStations() });
        return { ...r, source: 'live ootk calculation' };
      } catch (e) {
        this.notices.push(`live schedule failed (${(e as Error).message}); using bundled schedule`);
      }
    }
    return { ...this.loadBundled(), source: 'bundled file schedules/demo.json' };
  }
  private loadBundled(): { schedule: Schedule; meta: ScheduleMeta } {
    const schedule = JSON.parse(readFileSync(join(this.opts.schedulesDir, 'demo.json'), 'utf8')) as Schedule;
    const meta = JSON.parse(readFileSync(join(this.opts.schedulesDir, 'demo.meta.json'), 'utf8')) as ScheduleMeta;
    schedule.missionId = this.missionId;
    return { schedule, meta };
  }
  private writeMissionConfig() {
    let createdUtc = new Date(this.now()).toISOString();
    if (this.resumePlan) { try { createdUtc = JSON.parse(readFileSync(join(this.missionDir, 'mission.json'), 'utf8')).createdUtc ?? new Date(this.resumePlan.run.startedAtMs).toISOString(); } catch { createdUtc = new Date(this.resumePlan.run.startedAtMs).toISOString(); } }
    writeFileSync(join(this.missionDir, 'mission.json'), JSON.stringify({
      missionId: this.missionId, createdUtc, protocol: dictionary.protocol, ootk: this.opts.ootkVersion,
      station: this.scheduleMeta.station ?? DEFAULT_STATION, linkMode: this.linkModeConfigured, scheduleSource: this.scheduleSource,
      schedule: this.schedule, scheduleMeta: this.scheduleMeta,
    }, null, 1));
  }

  // ---------- logs ----------
  private append(file: string, line: string) {
    try { appendFileSync(join(this.missionDir, file), line + '\n'); } catch (e) { console.error(`session log ${file} failed: ${(e as Error).message}`); }
  }
  /** Something cybersecurity should know. A repeat raises the count of its row and is not written to the session log again. */
  security(r: SecurityReport) {
    const row = this.securityLog.add(r);
    if (row) this.event('security', r.target ?? undefined, row);
  }

  /**
   * A change to the security incidents. Only events in this console's security log can be linked. The session log entry has a kind of its
   * own, which no console log or download picks up, and no target, so that it is written whatever the incident is about.
   */
  private handleIncident(role: Role, position: ConsolePosition, m: Extract<ClientMessage, { type: 'incident' }>): string | null {
    const visible = seesSecurity(role, position) ? this.securityLog.view() : [];
    const r = this.incidents.act(role, position, m, visible, this.selected);
    if ('refused' in r) {
      if (r.report) this.security(r.report);
      return r.refused;
    }
    this.event('incident', undefined, r.entry);
    this.saveRun();
    return null;
  }

  /** A change to the findings of the analysis. Like an incident, it goes to the session log and to no console log. */
  private handleFinding(role: Role, position: ConsolePosition, m: Extract<ClientMessage, { type: 'finding' }>, viewed: TargetId | null): string | null {
    const r = this.findings.act(role, position, m, viewed);
    if ('refused' in r) {
      if (r.report) this.security(r.report);
      return r.refused;
    }
    this.event('finding', undefined, r.entry);
    this.saveRun();
    return null;
  }

  /** An error that nobody expected. The text of it stays out of the log, because it can quote a message or a key. */
  fault(where: string, e: unknown) {
    const name = e instanceof Error ? e.name : 'unknown', places = e instanceof Error ? (e.stack ?? '').split('\n').filter((l) => l.startsWith('    at ')).slice(0, 8) : [];
    console.error([`internal error in a ${where}: ${name}`, ...places].join('\n'));
    this.event('internal_error', undefined, { where, error: name });
  }
  event(kind: string, target?: TargetId, detail?: unknown) {
    const e: SessionEvent = { t: this.now(), kind, target, detail, ...(this.byInstructor(target, detail) ? { instructor: true } : {}) };
    this.events.push(e);
    // One entry came, so at most one of its kind is too many.
    let count = 0, oldest = -1;
    for (let i = this.events.length - 1; i >= 0; i--) if (!!(this.events[i] as SessionEvent).instructor === !!e.instructor) { count++; oldest = i; }
    if (count > EVENTS_KEPT) this.events.splice(oldest, 1);
    if (target !== 'replay') this.append('events.jsonl', JSON.stringify(e));
  }
  /** An event about an instructor command that the instructor sent. An operator who tries one is operator activity. */
  private byInstructor(target: TargetId | undefined, detail: unknown): boolean {
    const d = detail as { commandId?: unknown; role?: unknown } | null | undefined;
    return !!target && typeof d?.commandId === 'number' && d.role !== 'operator' && this.commanding[target].fromInstructor(d.commandId);
  }
  private logPacket(dir: 'rx' | 'tx', target: TargetId, bytes: Uint8Array, summary: string, instructor = false) {
    const rec = { t: this.now(), dir, target, hex: toHex(bytes), summary };
    this.packets.push(rec);
    if (this.packets.length > 400) this.packets.shift();
    if (target !== 'replay') this.append('packets.jsonl', JSON.stringify({ t: rec.t, target, dir, hex: rec.hex, ...(instructor ? { instructor } : {}) }));
  }

  /**
   * Store the attitude at capture with every cached image that has none yet: the nearest sample within 10 s from the
   * current session or from an earlier session whose log covers the capture. A definite "none found" is stored and
   * not searched again until playback arrives (retry).
   */
  async resolveAttitudes(id: TargetId, retry = false): Promise<void> {
    if (this.attBusy[id]) { this.attRerun[id] = retry && this.attRerun[id] !== 'full' ? 'retry' : 'full'; return; }
    this.attBusy[id] = true;
    try {
      const cache = this.imageCaches[id];
      for (const im of cache.needingAttitude(retry)) {
        try {
          if (im.attitude && !im.attitude.found) {
            // retry after playback: the current session's memory only
            const f = im.capturedUtcMs ? this.attResolver.inCurrent(id, im.capturedUtcMs) : null;
            if (f) cache.setAttitude(im.imageId, im.crc32, f);
          } else {
            cache.setAttitude(im.imageId, im.crc32, await this.attResolver.resolve(id, im.capturedUtcMs, this.now()));
          }
        } catch (e) { this.notices.push(`attitude at capture, image ${im.imageId}: ${(e as Error).message}`); }
      }
    } finally {
      this.attBusy[id] = false;
      const again = this.attRerun[id]; this.attRerun[id] = undefined;
      if (again) void this.resolveAttitudes(id, again === 'retry');
    }
  }
  private scheduleAttRetry(id: TargetId) {
    if (this.attTimer[id]) return;
    const t = setTimeout(() => { this.attTimer[id] = undefined; void this.resolveAttitudes(id, true); }, 1000);
    t.unref?.(); this.attTimer[id] = t;
  }

  /** Called with the points each received packet adds to the history store. */
  onHistoryAppend(fn: (target: TargetId, points: Appended[]) => void) { this.appendListeners.push(fn); }

  // ---------- flight side ----------
  private defsFor(id: TargetId): SysRowDef[] { return sysRowDefs(systemsProfile, this.limitsOverride, this.device[id].profile.limits); }

  /** Resolve the device profile from a hello and rebuild the effective limits when the profile or the reported model changed. */
  private applyDevice(id: TargetId, hello: any) {
    const next = resolveDevice(this.deviceProfiles, deviceFromHello(hello));
    const was = this.device[id];
    const same = was.profile.id === next.profile.id && was.exact === next.exact && was.reported?.manufacturer === next.reported?.manufacturer && was.reported?.model === next.reported?.model;
    if (same) return;
    this.device[id] = next;
    this.sysDefs[id] = this.defsFor(id);
    this.sysMon[id].setSpecs(this.sysDefs[id]);
    this.event('device_resolved', id, { profile: next.profile.id, exact: next.exact, manufacturer: next.reported?.manufacturer ?? null, model: next.reported?.model ?? null });
  }

  flightConnected(id: TargetId, link: FlightLink, address?: string) {
    const s = this.t[id];
    const source = address ?? 'unknown address';
    if (s.link) this.security({ kind: 'link_replaced', level: 'caution', target: id, source, text: 'A new connection took over the spacecraft link while the old one was open' });
    else this.security({ kind: 'link_opened', level: 'info', target: id, source, text: 'A spacecraft connected' });
    if (s.link) { try { s.link.close(4003, 'replaced by a new connection'); } catch { /* ignore */ } }
    s.space?.link.disconnected('a new connection of the craft replaced the old one'); s.space?.security.disconnected(); s.framed = false;
    s.link = link; s.hello = null; s.tm.connected(); this.acksOut[id].reset();
    const open = s.gaps[s.gaps.length - 1];
    if (open && open.endMs === null) open.endMs = this.now();
    this.ifaces.opened(id, classifyAddress(address, id));
    this.event('target_connected', id);
  }
  /** False for a connection that a newer one replaced. What it still delivers says nothing about the present one. */
  isCurrentLink(id: TargetId, link: FlightLink): boolean { return this.t[id].link === link; }
  flightClosed(id: TargetId, link: FlightLink, reason?: string) {
    const s = this.t[id];
    if (s.link !== link) return;
    s.link = null;
    s.space?.link.disconnected('the connection of the craft closed'); s.space?.security.disconnected();
    s.gaps.push({ startMs: this.now(), endMs: null });
    this.ifaces.closed(id, reason);
    this.event('target_disconnected', id, { reason: this.ifaces.view([]).targets.find((x) => x.target === id)?.lastDisconnectReason ?? null });
  }
  private applyRadio(s: TargetState, hello: any) {
    const craft = s.id === 'sim' || s.id === 'phone' ? parseCraftRadio(hello?.craft?.radio) : null;
    if (craft && s.radio) s.radio.connected(craft);
    else { s.radio?.close(); s.radio = craft && this.newRadio(s, craft); }
    const noise = this.linkNoise[s.id];
    s.radio?.setNoise('up', noise?.up ?? 0); s.radio?.setNoise('down', noise?.down ?? 0, noise?.downSite);
  }

  // ---------- space link (spaceLink.ts, linkSecurity.ts) ----------
  private readonly linkKeys: LinkKeySets;
  private readonly linkStore: LinkStore;
  /** For the start of the server: what somebody has to know about the saved keys of the space link. */
  readonly linkCautions: string[] = [];
  private readonly linkWritten = new Map<string, string>();
  private readonly linkSaveFailed = new Set<SentTarget>();
  private linksSavedAtMs = 0;
  private linksStarted = false;
  /** Until when a sent command may reach the craft, by command id. */
  private readonly linkDeadlines = new Map<number, number>();
  private readonly linkNoise: Partial<Record<TargetId, Partial<Record<LinkDirection, number>> & { downSite?: string }>> = {};
  private readonly cltuListeners = byTarget(() => new Set<CltuListener>());
  private readonly failedListeners = new WeakSet<CltuListener>();
  private readonly caduFilters = byTarget(() => new Set<CaduFilter>());

  /** The first keys: a file of its own only for the simulated craft, because the app of a phone has the training keys. */
  private firstKeys(id: SentTarget, scid: number): KeyFile { return (id === 'sim' ? this.linkKeys.get(scid) : undefined) ?? trainingKeyFileFor(scid); }
  /** Call it when the server listens: a start that fails must not use up numbers. The first craft with frames does it otherwise. */
  startLinks() {
    if (this.linksStarted) return;
    this.linksStarted = true;
    for (const name of this.linkStore.start()) this.linkCautions.push(`${name} can not be written. The spacecraft may refuse the first SAFE of this start, and of the next one, because a SAFE of the start before can have used its number. Send SAFE again then: the second one works, or a later one if several went out before.`);
    for (const { target, saved } of this.linkStore.all()) {
      const { firstKeys } = saved.security, file = linkFileName(target, saved.scid);
      if (firstKeys && firstKeys !== markOf(this.firstKeys(target, saved.scid))) this.linkCautions.push(`The saved keys in ${file} come from other first keys than the key file now given (KLSAT_LINK_KEYS, or the training keys without it). The saved keys stay in use. To change to the key file: stop the server, move ${file} and ${file}.bak out of ${LINK_FOLDER}, and start the server and the simulator with the same key file.`);
    }
    for (const text of this.linkCautions) this.security({ kind: 'link_security', level: 'caution', target: null, source: 'space link', text });
  }

  /** A craft that offers frames gets them. Returns whether it did. */
  private applyLink(s: TargetState, hello: any): boolean {
    const offer = hello?.capabilities?.link, id = s.id;
    const before = s.space?.link;
    s.framed = (id === 'sim' || id === 'phone') && !this.linkStore.plainTargets.includes(id) && offer?.version === 1 && Number.isInteger(offer.scid) && offer.scid >= 0 && offer.scid <= 1023;
    // A second hello can end the frames or name another craft: nothing of the link before goes on.
    if (before && (!s.framed || before.view().scid !== offer.scid)) { before.disconnected('the spacecraft ended the space link'); s.space!.security.disconnected(); this.saveLink(id as SentTarget); }
    if (s.framed) this.startLinks();
    if (s.framed && before?.view().scid !== offer.scid) { s.space = this.newSpace(id as SentTarget, offer.scid); this.saveLink(id as SentTarget); }
    if (s.radio) s.radio.framed = s.framed;
    return s.framed;
  }
  private newSpace(id: SentTarget, scid: number): NonNullable<TargetState['space']> {
    const copies: readonly LinkCopy[] | undefined = this.linkStore.find(id, scid);
    for (const { saved, older } of copies ?? []) {
      // A file can be complete JSON with damaged content.
      if (!restore({ state: saved.security, keys: saved.keys })) continue;
      let space;
      try { space = this.buildSpace(id, scid, saved, false); } catch { continue; }
      if (older) this.security({ kind: 'link_security', level: 'caution', target: id, source: 'space link', text: 'The saved keys and numbers of the space link are damaged. The copy before them is in use.' });
      else this.linkStore.trust(id, scid);
      return space;
    }
    return this.buildSpace(id, scid, undefined, copies !== undefined);
  }
  private buildSpace(id: SentTarget, scid: number, saved: LinkSaved | undefined, damaged: boolean): NonNullable<TargetState['space']> {
    const s = this.t[id];
    const random = this.opts.randomBytes ?? randomBytes, save = () => this.saveLink(id);
    if (damaged) this.security({ kind: 'link_security', level: 'caution', target: id, source: 'space link', text: `The saved keys and numbers of the space link are damaged. Only SAFE can go out until ${id === 'sim' ? 'the link is resynchronized' : 'this spacecraft is switched to plain packets (action link_plain)'}.` });
    const security: LinkSecurity = new LinkSecurity({
      scid, random, save, now: () => this.now(), clock: this.clock, file: this.firstKeys(id, scid), resettable: id === 'sim',
      uplink: { refusal: () => link.refusal(MAP.security), send: (unit) => link.sendSequenced(unit) },
      report: (kind, level, text) => this.security({ kind, level, target: id, source: 'space link', text }),
      saved: saved && { state: saved.security, keys: saved.keys }, damaged,
      resetEnded: (problem, reason) => {
        if (!problem) link.restart(reason);
        link.release();
        this.event('link_reset', id, problem ? { state: 'failed', reason: problem } : { state: 'done' });
      },
    });
    const link: SpaceLink = new SpaceLink({
      scid, save, now: () => this.now(), clock: this.clock, random: this.opts.random ?? Math.random, protection: security, saved: saved?.link,
      channel: { symbolErrorRate: (direction) => s.radio?.symbolErrorRate(direction) ?? null, count: (direction, arrived) => s.radio?.count(direction, arrived), answerDelayMs: () => s.radio?.answerDelayMs ?? 0 },
      deliver: (packet) => {
        if (packet.length > 6 && (((packet[0] & 7) << 8) | packet[1]) === PROCEDURE_APID) security.receive(packet);
        else this.acceptPacket(id, packet, true);
      },
      event: (kind, detail) => this.event(kind, id, detail),
    });
    link.onCltu((cltu) => tellCltu(this.cltuListeners[id], cltu, this.failedListeners, (text) => this.event('link_listener_failed', id, { text })));
    link.onCadu((cadu) => filterCadus(this.caduFilters[id], cadu));
    return { link, security };
  }
  /** Before each command frame and once a second for the telemetry numbers. Returns whether the present state is on the disk; it never throws. */
  private saveLink(id: SentTarget): boolean {
    const { space } = this.t[id];
    // The first frame can not come before the space link is there.
    if (!space) return true;
    try {
      const { scid } = space.link.view(), name = linkFileName(id, scid);
      const saved: LinkSaved = { scid, link: space.link.snapshot(), security: space.security.snapshot(), keys: space.security.keyText() };
      const text = JSON.stringify(saved);
      // Frames that the ground rejected change nothing, so they cost no write.
      if (this.linkWritten.get(name) !== text) {
        this.linkStore.save(id, saved, text);
        this.linkWritten.set(name, text);
      }
      if (this.linkSaveFailed.delete(id)) this.event('link_save_restored', id);
      return true;
    } catch (e) {
      if (!this.linkSaveFailed.has(id)) { this.linkSaveFailed.add(id); this.event('link_save_failed', id, { code: (e as NodeJS.ErrnoException).code ?? 'unknown' }); }
      return false;
    }
  }
  private saveLinks() { this.linksSavedAtMs = this.clock(); this.saveLink('sim'); this.saveLink('phone'); }
  /** T1, deadlines and the save of the telemetry numbers. */
  private linkTick() {
    let open = false;
    for (const id of ['sim', 'phone'] as const) {
      const { space, link } = this.t[id];
      space?.security.tick(); space?.link.tick();
      open ||= !!space && !!link;
    }
    if (open && this.clock() - this.linksSavedAtMs >= LINK_SAVE_MS) this.saveLinks();
  }
  /** The craft has other keys than the ground: the simulator gets new ones without a request. */
  private repairLink(id: SentTarget) {
    const { space, link, framed } = this.t[id];
    if (space && link && framed && space.security.needsRepair()) this.resetLink(id, 'the two ends had different keys or numbers', true);
  }
  /** The problem of the link security that stops every command but SAFE, or null. */
  private securityBlock(id: TargetId, opcode: number, args: CommandRecord['args']): string | null {
    const { framed, space } = this.t[id];
    return framed && !INSTRUCTOR_OPS.has(opcode) && !KLSAT_COMMANDS.neverHeld(opcode, args) ? space?.security.problem ?? null : null;
  }
  /** Why the space link can not take this command now, or null. Null also for a craft without frames. */
  private linkRefusal(id: TargetId, opcode: number, args: CommandRecord['args'], expedited?: boolean): string | null {
    const { framed, space } = this.t[id];
    if (!framed || !space || INSTRUCTOR_OPS.has(opcode)) return null;
    return this.goesExpedited(opcode, args, expedited) ? space.link.expeditedRefusal(KLSAT_COMMANDS.neverHeld(opcode, args)) : space.link.refusal();
  }
  /** SAFE waits for nothing, so it never depends on the sequence-controlled service. */
  private goesExpedited(opcode: number, args: CommandRecord['args'], expedited?: boolean): boolean { return !!expedited || KLSAT_COMMANDS.neverHeld(opcode, args); }
  private uplinkFramed(s: TargetState, link: SpaceLink, cmd: Command, data: Uint8Array, own: boolean) {
    const { id } = s, { commandId } = cmd, rec = this.commanding[id].find(commandId);
    // What goes out decides whether it is SAFE: the network can deliver a command with the number of another one.
    const args: CommandRecord['args'] = cmd.opcode === OPCODE.SET_MODE ? { mode: cmd.mode ?? 0 } : {};
    const outcome = (result: LinkOutcome, reason: string | null) => {
      // Another copy can still go out, unless the network drops copies.
      const state = result === 'not-sent' && this.network && !this.network.protection.dropCopies ? 'unknown' : result;
      this.commanding[id].transported(commandId, state, reason);
      if (state === 'unknown' || state === 'not-sent') this.event('uplink_outcome', id, { commandId, outcome: state, reason });
    };
    // The time counts from the click: a command that waited in the network must not run after its console gave up.
    // No console waits for a bundle that somebody else put into the network, or for a second copy: its time counts from its arrival here.
    const deadlineMs = own ? this.linkDeadlines.get(commandId) ?? this.clock() : this.clock() + NO_RESPONSE_MS;
    const unit = { data, mapId: MAP.commands, commandId, deadlineMs, outcome, always: KLSAT_COMMANDS.neverHeld(cmd.opcode, args) };
    const refused = this.goesExpedited(cmd.opcode, args, rec?.expedited) ? link.sendExpedited(unit) : link.sendSequenced(unit);
    if (refused) outcome('not-sent', refused);
    return refused;
  }
  private linksView(role: Role, position: ConsolePosition): NonNullable<Snapshot['links']> {
    const out: NonNullable<Snapshot['links']> = {};
    for (const id of ['sim', 'phone'] as const) {
      const { space, framed, hello } = this.t[id];
      // Between a new connection and its hello the last state stays.
      if (!space || (hello && !framed)) continue;
      const view: SpaceLinkView = space.link.view();
      out[id] = seesSecurity(role, position) ? { ...view, security: space.security.view() } : view;
    }
    return out;
  }
  private handleLink(role: Role, position: ConsolePosition, m: Extract<ClientMessage, { type: 'cop1' | 'linkSecurity' }>, target?: TargetId): string | null {
    const isCop1 = m.type === 'cop1';
    if (position === 'WALL' || !(isCop1 ? mayOperateStation(role, position) : mayHoldCommands(role, position))) {
      this.security({ kind: 'authority_refused', level: 'caution', target: null, source: `${role} at ${position}`, text: isCop1 ? 'Tried to control COP-1 without the authority' : 'Tried a key procedure without the authority' });
      if (position === 'WALL') return 'the wall display is read-only';
      return isCop1 ? 'COP-1 belongs to COMMS and FLIGHT' : 'the keys of the space link belong to CYBER';
    }
    if (target === 'replay') return 'a replay has no space link to control';
    const s = m.target === 'sim' || m.target === 'phone' ? this.t[m.target] : null;
    if (!s?.space || !s.framed) return 'this target has no space link with frames';
    if (m.type === 'cop1') {
      const value = m.directive === 'auto-start' ? m.on : m.value;
      const refused = s.space.link.directive(m.directive, value);
      if (!refused) this.event('cop1_directive', s.id, { directive: m.directive, value, role, position });
      return refused;
    }
    const { procedure, masterKeyId, keyIds, keyId, spi, counter, window } = m;
    const args: LinkProcedureArgs = { masterKeyId, keyIds, keyId, spi, counter, window };
    const refused = s.space.security.start(procedure, args, `${role} at ${position}`);
    if (!refused) this.event('link_security', s.id, { role, position, procedure, keyIds: keyIds ?? [], spi });
    return refused;
  }
  /** Offers the craft new keys and numbers; both ends change to them when it accepts. The events say nothing about the contents. */
  private resetLink(id: TargetId, reason = 'the link was resynchronized', automatic = false): string | null {
    const s = this.t[id];
    if (!s?.link || !s.space || !s.framed) return 'this target has no space link with frames';
    // Only the simulator does it. With another craft the two sides would have different keys from then on.
    if (id !== 'sim') return 'only the simulator can be resynchronized; switch this spacecraft to plain packets (link_plain) instead';
    s.link.send(JSON.stringify(s.space.security.reset(reason, automatic)));
    return null;
  }
  /** For a craft that can not be resynchronized: it keeps its offer of frames, and the ground stops taking it. */
  private plainLink(id: unknown, on: unknown): string | null {
    if ((id !== 'sim' && id !== 'phone') || typeof on !== 'boolean') return 'bad arguments';
    if (this.linkStore.plainTargets.includes(id) === on) return null;
    try { this.linkStore.setPlain(id, on); } catch { return 'the choice could not be saved, so nothing changed'; }
    this.event('link_plain', id, { on });
    this.security({ kind: 'link_security', level: 'caution', target: id, source: 'space link', text: on ? 'The space link uses plain packets without protection' : 'The space link uses protected frames again when the spacecraft offers them' });
    const { link } = this.t[id];
    if (link) { this.flightClosed(id, link, 'the ground changed the kind of link'); link.close(4004, 'the kind of link changed, connect again'); }
    return null;
  }

  // ---------- hooks for a simulation layer outside this repository ----------
  // Generic access to the simulated radio path of a target with frames. None of them needs the craft to be connected yet.
  /** Puts octets on the uplink as another transmitter would. The operators see only what the craft makes of them. */
  airUplink(target: SentTarget, bytes: Uint8Array, options: { symbolErrorRate?: number } = {}) {
    const s = this.t[target];
    if (s.framed) s.space?.link.airForeign(bytes, options.symbolErrorRate ?? s.radio?.symbolErrorRate('up') ?? 0);
  }
  /** Calls [listener] with every CLTU the ground transmits. An exception from it stops nothing. Returns a function that ends it. */
  onCltu(target: SentTarget, listener: CltuListener): () => void {
    this.cltuListeners[target].add(listener);
    return () => { this.cltuListeners[target].delete(listener); };
  }
  /**
   * Calls [filter] with every CADU that reaches the receiver, before decoding. It returns null to drop the CADU, other octets to replace it,
   * several CADUs in their order on the air to insert some, or nothing to leave it as it is. Returns a function that ends it.
   */
  onCadu(target: SentTarget, filter: CaduFilter): () => void {
    this.caduFilters[target].add(filter);
    return () => { this.caduFilters[target].delete(filter); };
  }
  /**
   * SECRET: a copy of the key that an association of the simulated craft works with now, or null without a link, association or key.
   * Only for training code in this process. No route, message, log, state or file may carry the result. A phone has no answer here.
   */
  linkTrafficKey(target: string, spi: number): { keyId: number; key: Uint8Array } | null {
    if (target !== 'sim') return null;
    const { space, link, framed } = this.t.sim;
    return space && link && framed ? space.security.trafficKey(spi) : null;
  }
  /** Extra noise at the two receivers in dB, 0 for none; a direction that is left out keeps its value. It lowers the margin of the modeled radio path; a target without one is not affected. With several sites the downlink noise is at the site selected at the time and stays there after a handover. */
  linkInterference(target: SentTarget, extra: { upDb?: number; downDb?: number }) {
    for (const [direction, db] of [['up', extra.upDb], ['down', extra.downDb]] as const) {
      if (db === undefined) continue;
      if (!Number.isFinite(db) || db < 0) throw new RangeError('extra noise is 0 dB or more');
      const noise = this.linkNoise[target] ??= {}, { radio } = this.t[target];
      noise[direction] = db;
      if (direction === 'down') { radio?.setNoise('down', 0, noise.downSite); noise.downSite = radio?.selectedSite; }
      radio?.setNoise(direction, db);
    }
  }

  /** For each schedule that this ground makes, so that it has a pass list for every site. */
  private furtherStations() { const { furtherSites } = this.opts; return furtherSites?.length ? { furtherStations: furtherSites.map(({ id, station }) => ({ id, station })) } : {}; }
  /** Newest first, of all sites. After a restart the further sites are in the saved state until the craft connects. */
  private contactsOf(s: TargetState, max?: number): ContactRecord[] {
    if (s.radio) return s.radio.contacts(max);
    const further = Object.entries(s.radioSaved?.sites ?? {}).map(([id, saved]) => ({ id, contacts: new ContactRecorder(saved.contacts) }));
    return joinContacts([{ id: this.scheduleMeta.sites?.[0]?.id ?? FIRST_SITE_ID, contacts: s.contacts }, ...further], max);
  }

  /** The ground sites, which every craft with a modeled radio shares. Null before the first one. */
  private sites: GroundSites | null = null;
  private assignmentsSaved?: Record<string, string>;
  /** The saved link of a craft that has not come back, with the sites as they are now. */
  private withSites(saved?: RadioSaved): RadioSaved | undefined {
    if (!saved || !this.sites) return saved;
    const { sites, ...first } = this.sites.snapshot();
    if (!sites) return { ...saved, ...first };
    return { ...saved, ...first, sites: Object.fromEntries(Object.entries(sites).flatMap(([id, site]) => (saved.sites?.[id] ? [[id, { ...site, contacts: saved.sites[id].contacts }]] : []))) };
  }
  /** The orbit in which the ground expects a craft. */
  private orbitOf(id: TargetId): [string, string] { return this.opts.orbits?.[craftFromHello(this.t[id].hello)?.id ?? ''] ?? KLSAT_TLE; }

  /** The other craft with a modeled radio that runs a schedule now. */
  private otherRunning(id: TargetId): { id: SentTarget; utcMs: number; rate: number } | null {
    if (id !== 'sim' && id !== 'phone' || !this.t[id].radio) return null;
    const other = id === 'sim' ? 'phone' : 'sim', s = this.t[other], clockS = this.estClockS(s).s;
    if (!s.radio || !s.link || !s.hello || !s.scheduleSent || clockS === null) return null;
    const { startUtcMs, rate } = s.scheduleSent.schedule;
    return { id: other, utcMs: startUtcMs + clockS * 1000, rate };
  }
  /** The craft share the dishes, so they need one mission time: the other one goes to the time that this one has got. */
  private takeOtherAlong(id: TargetId, keeps: boolean) {
    const other = this.otherRunning(id), sent = this.t[id].scheduleSent, clockS = this.estClockS(this.t[id]).s;
    if (!other || !sent || clockS === null) return;
    const refusal = this.setTime(sent.schedule.startUtcMs + clockS * 1000, sent.schedule.rate, other.id, 'follows', undefined, keeps);
    if (refusal) this.notices.push(`${other.id}: ${refusal}`);
  }

  /** Where two craft need one dish. Null while only one has a modeled radio. */
  private dishPlan(): DishPlanView | null {
    if (!this.sites?.isShared) return null;
    const crafts = (['sim', 'phone'] as const).flatMap((id) => { const { radio, hello } = this.t[id]; return radio ? [{ id, radio, name: craftFromHello(hello)?.name ?? id }] : []; });
    const [a, b] = crafts.map(({ radio }) => radio);
    if (!a || !b) return null;
    const isSameTime = a.rate === b.rate && Math.abs(a.missionTimeMs - b.missionTimeMs) <= SAME_TIME_S * 1000 * Math.max(1, a.rate ?? 1);
    const passes = crafts.map(({ id, radio }) => ({ craft: id, sites: radio.sitePasses() ?? [] }));
    if (!isSameTime) return { isSameTime, conflicts: [] };
    const conflicts = passes[0]!.sites.flatMap(({ site, name }) => passConflicts(
      passes.map(({ craft, sites }) => ({ craft, passes: sites.find((x) => x.site === site)?.passes ?? [] })), a.missionTimeMs,
    ).map(({ fromMs, toMs, passes: pair }) => ({
      site, siteName: name, fromMs, toMs, passes: pair.map(({ craft, ...pass }) => ({ target: craft as SentTarget, name: crafts.find((c) => c.id === craft)!.name, ...pass })),
    })));
    return { isSameTime, conflicts: conflicts.sort((x, y) => x.fromMs - y.fromMs).slice(0, CONFLICTS_SHOWN) };
  }

  /** Goes on with the station of the earlier run, if there is one. */
  private newRadio(s: TargetState, craft: CraftRadio): RadioLink {
    const seed = `${this.missionId} ${s.id}`, now = () => this.now(), meta = () => s.scheduleSent?.meta ?? this.scheduleMeta;
    const configs = [{ id: meta().sites?.[0]?.id ?? FIRST_SITE_ID, config: S_BAND_LEO_STATION }, ...(this.opts.furtherSites ?? []).map(({ id, config }) => ({ id, config: config ?? S_BAND_LEO_STATION }))];
    const makeSites = (saved?: RadioSaved) => new GroundSites(seed, now, configs, saved, this.assignmentsSaved);
    // The sites are the same for all craft, so the saved state of either one has them.
    const other = this.t[s.id === 'sim' ? 'phone' : 'sim'];
    const make = (saved?: RadioSaved) => {
      const sites = this.sites ?? makeSites(saved ?? other.radioSaved);
      const made = new RadioLink(craft, seed, meta, now, saved, s.contacts, undefined, undefined, { sites, craft: s.id, tle: () => this.orbitOf(s.id) }, this.opts.relays);
      this.sites = sites;
      return made;
    };
    const saved = s.radioSaved; s.radioSaved = undefined;
    let radio: RadioLink;
    try { radio = make(saved); }
    catch (e) { this.event('station_not_restored', s.id, { reason: (e as Error).message }); if (!this.sites) other.radioSaved = undefined; radio = make(); }
    radio.updateOther = (id) => this.t[id as SentTarget].radio?.tick();
    radio.onResource = (change) => this.event('resource_status', s.id, change);
    return radio;
  }
  flightText(id: TargetId, text: string) {
    const s = this.t[id];
    let m: any;
    try { m = JSON.parse(text); } catch { this.event('bad_control', id, text.slice(0, 80)); return; }
    if (m.type === 'hello') {
      if (!dictionary.protocolsAccepted.includes(m.protocol)) { s.link?.close(4002, 'protocol version mismatch'); this.event('protocol_mismatch', id, m.protocol); return; }
      if (m.target !== id) { s.link?.close(4002, 'target mismatch'); this.event('target_mismatch', id, m.target); return; }
      s.hello = m; this.ifaces.hello(id, m);
      s.sleeping = false; s.radioOffUntilMs = null;
      this.applyDevice(id, m);
      this.applyRadio(s, m);
      this.event('hello', id, m);
      const framed = this.applyLink(s, m), socket = s.link;
      // A craft without its old state takes old frames for new ones, so both sides get new numbers before the first command.
      // The same without the numbers of the ground. A phone does not take new keys, so it goes on with the first ones.
      if (framed && s.space!.security.connected() && id === 'sim') this.resetLink(id, undefined, true);
      socket?.send(JSON.stringify({ type: 'paired', missionId: this.missionId, playbackAck: true, ...(framed ? { link: 1 } : {}), ...(this.filesOn(s) ? { files: 1 } : {}) }));
      if (this.filesOn(s)) this.files.of(id as FileTarget).craft(m.capabilities.files.entity);
      else if (id === 'sim' || id === 'phone') this.files.of(id).noFiles();
      if (framed && socket) s.space!.link.connected((bytes) => this.travel(s, 'up', () => { if (s.link === socket) socket.send(bytes); }));
      if (this.selected === null && id !== 'replay') this.selected = id;
      if (this.autoSend) this.sendSchedule(id);
    } else if (m.type === 'sim_state') {
      // Simulator truth: never an event, so it reaches neither the log files nor an operator.
      if (s.radio && !s.radio.stateMessage(m)) this.event('bad_control', id, 'sim_state');
    } else if (m.type === 'contact_request' || m.type === 'sleep_notice') {
      const { link } = s;
      if (s.radio?.passes('down') ?? true) this.travel(s, 'down', () => { if (s.link === link) this.contactMessage(id, m); });
    } else if (m.type === 'link_reset_ack') {
      if (!s.space?.security.resetAnswer(m)) this.event('bad_control', id, 'link_reset_ack');
    } else if (m.type === 'schedule_ack') {
      if (s.scheduleSent) s.scheduleSent.ackAtMs = this.now();
      this.event('schedule_ack', id, m);
      this.saveRun();
    } else this.event('control', id, m);
  }
  /** What the craft says about a contact, once it is here. It takes as long as the frames, so it stays behind those sent before it. */
  private contactMessage(id: TargetId, m: any) {
    const s = this.t[id];
    if (m.type === 'contact_request') {
      const r = answerContact(s.hold, this.procedureRunning(id), this.now(), this.consolePos.size > 0 ? this.opts.listenS ?? LISTEN_S : 0);
      this.event('contact_request', id);
      this.applyHold(s, r);
      return;
    }
    s.sleeping = true;
    s.radioOffUntilMs = m.radioOff === true && Number.isFinite(m.wakeInS) ? this.now() + m.wakeInS * 1000 : null;
    if (s.hold.untilMs !== null) { s.hold = { ...s.hold, untilMs: null, procedure: false }; this.saveRun(); }
    this.event('craft_sleeping', id, { reason: String(m.reason).slice(0, 20), radioOff: m.radioOff === true, wakeInS: m.wakeInS ?? null });
  }

  // ---------- contact handshake (hold.ts) ----------
  private procedureRunning(id: TargetId): boolean {
    return this.proc.holdsContact(id);
  }
  private craftAwake(s: TargetState): boolean { return !!s.link && !!s.hello && !s.sleeping && s.tm.last('housekeeping')?.mode === 2; }
  private applyHold(s: TargetState, r: HoldResult) {
    const changed = r.state.armedS !== s.hold.armedS || r.state.untilMs !== s.hold.untilMs || r.state.procedure !== s.hold.procedure;
    s.hold = r.state;
    if (r.send && s.link) {
      const { link } = s, { send } = r, go = () => {
        const j = JSON.stringify(send);
        // Behind the commands that are still on their way.
        if (s.radio?.passes('up') ?? true) this.travel(s, 'up', () => { if (s.link === link) link.send(j); });
        this.ifaces.tx(s.id, j.length, false);
        this.event('contact_instruction', s.id, { action: send.action, holdS: 'holdS' in send ? send.holdS : undefined, procedure: r.state.procedure || undefined });
      };
      this.releases.delete(s.id);
      // A released craft can go to sleep at once, so the commands before the release must be up first.
      if (send.action === 'RELEASE' && (s.id === 'sim' || s.id === 'phone') && this.commandsUnderway(s.id, link)) this.releases.set(s.id, { link, go });
      else go();
    }
    if (changed) this.saveRun();
  }
  /** Releases that wait for commands in the network. */
  private releases = new Map<TargetId, { link: FlightLink; go(): void }>();
  private savedAtMs = 0;
  /** Called by the server's broadcast timer: keeps the modeled station running with no console open, and saves it. */
  radioTick() {
    const radios = (['sim', 'phone'] as const).flatMap((id) => this.t[id].radio ?? []);
    for (const radio of radios) radio.tick();
    this.recordTracking();
    this.recordMargins();
    if (radios.length && this.now() - this.savedAtMs >= STATION_SAVE_MS) this.saveRun();
  }
  /** The measured margins of the present pass of each craft, once a second. The rate is found from the signal, so the prediction never moves with it. */
  private recordMargins() {
    const now = this.now();
    if (Math.abs(now - this.marginsAtMs) < MARGIN_SAMPLE_MS) return;
    this.marginsAtMs = now;
    for (const target of ['sim', 'phone'] as const) {
      const { radio } = this.t[target], prediction = radio?.prediction();
      if (!radio || !prediction) continue;
      const { marginDb } = radio.view();
      this.marginLog(target, radio.selectedSite).add(prediction.pass, { utcMs: radio.missionTimeMs, marginDb: marginDb === null ? null : marginDb - this.rateDb(target, prediction), atMs: now });
    }
  }
  /** A lower rate leaves more energy for each bit. */
  private rateDb(target: 'sim' | 'phone', prediction: LinkPrediction): number {
    const radio = this.t[target].radio!.view();
    return radio.marginDb === null ? 0 : 10 * Math.log10(prediction.bitRateBps / radio.bitRateBps);
  }
  private recordTracking() {
    for (const target of ['sim', 'phone'] as const) {
      const s = this.t[target];
      if (!s.radio) continue;
      const radio = s.radio.view();
      if (radio.state !== 'locked') continue;
      const hk = s.tm.last('housekeeping'), sent = s.scheduleSent;
      this.tracking.record({
        target, radio, nowMs: this.now(),
        // The clock the dish is pointed by. The one in housekeeping has whole seconds only; it tells whether the time is known at all.
        utcMs: hk && missionMs(s, hk.utcMs) !== null ? s.radio.missionTimeMs : null,
        // A schedule that only extends the time keeps the clock it extends.
        clock: sent ? `${sent.runningSinceUtcMs ?? sent.schedule.startUtcMs}/${sent.schedule.rate}` : 'utc',
        contact: s.radio.contactRecorder.records(1).find((c) => c.open)?.id ?? 0,
        station: s.radio.siteViews().find((v) => v.radiates)!.name, craft: craftFromHello(s.hello)?.name ?? target,
      });
    }
  }
  /** Called by the server's broadcast timer: the automatic hold while a procedure runs. */
  holdTick() {
    for (const id of ['sim', 'phone'] as const) this.applyHold(this.t[id], procedureHold(this.t[id].hold, this.procedureRunning(id), this.craftAwake(this.t[id]), this.now()));
  }
  /** Called by the server's broadcast timer: send the next waiting command when it may go. */
  queueTick() { this.queues.sim.tick(); this.queues.phone.tick(); }
  /** The simulated network between mission control and the uplink. Null when commands go straight to the uplink. */
  readonly network: CommandNetwork | null = null;
  private commandsUnderway(id: SentTarget, link: FlightLink): boolean { return !!this.network?.busy(id, link) || !!this.t[id].space?.link.commanding; }
  /** Called by the server's broadcast timer: commands that came through the network go up. */
  networkTick() {
    this.network?.tick(this.now());
    this.linkTick();
    this.files.tick();
    for (const id of ['sim', 'phone'] as const) {
      const waits = this.releases.get(id);
      if (!waits || (this.t[id].link === waits.link && this.commandsUnderway(id, waits.link))) continue;
      this.releases.delete(id);
      if (this.t[id].link === waits.link) waits.go();
    }
  }
  private handleHold(role: Role, position: ConsolePosition, m: Extract<ClientMessage, { type: 'contact_hold' }>): string | null {
    if (role !== 'instructor' && position !== 'FLIGHT') return 'the hold setting belongs to FLIGHT or the instructor';
    const id = m.target ?? this.selected;
    if (id !== 'sim' && id !== 'phone') return 'no live target selected';
    const s = this.t[id];
    if (m.action === 'arm' && !Number.isFinite(m.durationS)) return 'bad arguments';
    const r = m.action === 'arm' ? setHold(s.hold, m.durationS!, this.craftAwake(s), this.now()) : releaseHold(s.hold, this.craftAwake(s), this.now());
    this.event(m.action === 'arm' ? 'hold_set' : 'hold_released', id, { role, position, durationS: m.durationS });
    this.applyHold(s, r);
    return null;
  }

  // Receive-only targets never get a FlightLink, hello, command or schedule.
  private downlink(id: 'bench' | 'hackrf', hex: string) {
    const bytes = fromHex(hex);
    let packet: Packet;
    try { packet = decode(bytes); } catch { return false; }
    if (!['housekeeping', 'sensors', 'attitude', 'gps', 'craftStatus'].includes(packet.kind) ||
        !Number.isSafeInteger(packet.utcMs) || packet.utcMs < 0 || packet.utcMs > 8640000000000000) return false;
    this.ingestPacket(id, bytes, packet);
    return true;
  }

  private connected(s: TargetState) {
    if (s.id !== 'bench' && s.id !== 'hackrf') return !!s.link && !!s.hello;
    const tm = this.opts.station?.view().telemetry;
    return tm?.mode === s.id && tm.ready && tm.ageMs !== null && tm.ageMs < this.frameStaleMs;
  }

  /** Hands over a frame at once, or after its time on the long way over a relay. Frames of one direction keep their order. */
  private travel(s: TargetState, direction: LinkDirection, arrive: () => void) {
    const line = (this.lines[`${s.id} ${direction}`] ??= { waiting: 0, lastMs: 0 });
    const now = performance.now(), dueMs = Math.max(now + (s.radio?.delayMs ?? 0), line.waiting ? line.lastMs : 0);
    if (dueMs <= now && !line.waiting) return arrive();
    line.waiting++; line.lastMs = dueMs;
    const timer = setTimeout(() => { line.waiting--; arrive(); }, Math.ceil(dueMs - now));
    (timer as { unref?: () => void }).unref?.();
  }
  private readonly lines: Record<string, { waiting: number; lastMs: number }> = {};
  flightBinary(id: TargetId, bytes: Uint8Array) {
    const { framed, space } = this.t[id];
    if (framed && space && isCadu(bytes)) {
      // The path counts as it is when the craft sends, also when the frame is on its way for a while.
      const { link, radio } = this.t[id], rate = radio?.symbolErrorRate('down') ?? null;
      this.travel(this.t[id], 'down', () => {
        // A frame that was still on its way when the connection changed belongs to none.
        if (this.t[id].link !== link || this.t[id].space !== space) return;
        space.link.receive(bytes, rate);
        this.repairLink(id as SentTarget);
      });
    } else this.acceptPacket(id, bytes, false);
  }
  // ---------- pictures by CFDP (pictureFiles.ts) ----------
  /** The craft of this connection sends pictures as files: only with frames, and as the craft whose frames they are. */
  private filesOn(s: TargetState): boolean {
    const offer = s.hello?.capabilities?.files;
    return s.framed && offer?.version === 1 && offer.entity === s.hello.capabilities.link.scid;
  }
  /** Contact as the station sees it. */
  private fileContact(s: TargetState): boolean {
    // 'cable' is the radio that is not modeled: the ENGINEERING link, or a schedule whose contacts are not real passes.
    if (!s.link || !this.filesOn(s) || (s.radio && !s.radio.isTwoWay)) return false;
    const contact = s.tm.contact();
    // The craft's own rules (PROTOCOL.md): in ENGINEERING link mode packets flow out of contact too, and its contact flag still
    // follows the schedule. One that `listensAlways` hears the ground whenever it is heard itself.
    return contact.fresh && (contact.yes || this.linkModeOf(s) === 'ENGINEERING' || s.hello.capabilities.link.listensAlways === true);
  }
  private acceptFilePdu(id: TargetId, bytes: Uint8Array, fromFrame: boolean) {
    // A recording has no transactions.
    if (id === 'replay') return;
    const s = this.t[id];
    let problem: string | null = 'file packets are only taken from the frames of a craft that offers files';
    if (fromFrame && this.filesOn(s)) {
      try {
        const p = decodeFilePdu(bytes);
        problem = p.type === 0 ? this.files.of(id as FileTarget).receive(s.hello.capabilities.files.entity, p.pdu) : 'the packet is of the uplink type';
      } catch (e) { problem = (e as Error).message; }
    }
    this.ifaces.packet(id, APID.FILE_PDU, bytes.length);
    this.logPacket('rx', id, bytes, problem ? 'FILE PDU not taken' : 'FILE PDU');
    if (problem) this.event('invalid_packet', id, { code: 'file-pdu', reason: problem });
  }
  private sendFilePdu(id: FileTarget, pdu: Uint8Array) {
    const space = this.t[id].space!;
    const data = encodeFilePdu(pdu, this.fileSeq++, 1);
    // No deadline: a PDU that ran out of time would end the service under the commands. The CFDP timers repeat what gets lost.
    const refused = space.link.sendSequenced({ data, mapId: MAP.commands, commandId: null, deadlineMs: Number.POSITIVE_INFINITY, outcome: () => undefined, always: false, file: true });
    if (refused) return;
    this.ifaces.tx(id, data.length, true);
    this.logPacket('tx', id, data, 'FILE PDU');
  }
  private requestAgain(id: FileTarget, imageId: number): 'sent' | 'wait' | 'drop' {
    const commanding = this.commanding[id];
    if (commanding.refusal(OPCODE.GET_IMAGE, 'operator') !== null || commanding.holdRefusal(OPCODE.GET_IMAGE, { imageId }) !== null || this.linkRefusal(id, OPCODE.GET_IMAGE, { imageId }) !== null) return 'wait';
    const rec = this.command('operator', { type: 'command', name: 'GET_IMAGE', imageId }, { auto: true, target: id });
    return rec && rec.stage !== 'refused' ? 'sent' : 'drop';
  }
  /** A picture that came as a file takes the same way as one of chunks. */
  private storeFilePicture(s: TargetState, p: ArrivedPicture): { computed: number; problem: string | null } {
    // The mission time the craft sent counts only where this ground would tell one itself.
    const missionMsOfCapture = p.capturedMissionMs !== null && p.capturedMissionMs > 0 && p.capturedUtcMs !== null && captureMissionMs(s, p.capturedUtcMs) !== null ? p.capturedMissionMs : undefined;
    const r = this.keepPicture(s, p.imageId, p.data, p.data.length, p.crc32, p.capturedUtcMs ?? undefined, missionMsOfCapture);
    this.event(r.problem ? 'image_bad' : 'image_ok', s.id, { imageId: p.imageId, detail: r.problem ?? 'length and CRC-32 verified', crc32: hex32(p.crc32) });
    return r;
  }
  private handleFileAction(role: Role, position: ConsolePosition, m: Extract<ClientMessage, { type: 'file_action' }>, target?: TargetId): string | null {
    const refused = authorityRefusal(role, position, 'GET_IMAGE');
    if (refused) {
      this.security({ kind: 'authority_refused', level: 'caution', target: null, source: `${role} at ${position}`, text: 'Tried to act on a file transfer without the authority' });
      return position === 'WALL' ? 'the wall display is read-only' : refused;
    }
    if (target === 'replay') return 'replay: commands are disabled, the console shows a recording';
    const id = m.target ?? this.selected;
    if (id !== 'sim' && id !== 'phone') return 'no live target selected';
    if (!['suspend', 'resume', 'cancel', 'report'].includes(m.action) || !Number.isInteger(m.transaction)) return 'bad arguments';
    const r = this.files.of(id).act(m.transaction, m.action);
    if ('refused' in r) return r.refused;
    this.event('file_action', id, { transaction: m.transaction, action: m.action, role, position, ...r });
    return null;
  }

  /** A packet alone in a message, or one out of the frames. */
  private acceptPacket(id: TargetId, bytes: Uint8Array, fromFrame: boolean) {
    if (isFilePdu(bytes)) { this.acceptFilePdu(id, bytes, fromFrame); return; }
    let p: Packet;
    try { p = decode(bytes); } catch (e) {
      this.ifaces.frameError(id, bytes.length);
      this.logPacket('rx', id, bytes, `INVALID ${(e as CodecError).code}`);
      if (id !== 'replay') this.security({ kind: 'invalid_packet', level: 'caution', target: id, source: 'spacecraft link', text: `A packet could not be read (${(e as CodecError).code})` });
      this.event('invalid_packet', id, { code: (e as CodecError).code, hex: toHex(bytes).slice(0, 80) });
      return;
    }
    const s = this.t[id];
    if (!fromFrame && !this.offLink(s, p)) {
      // With frames, a bare packet is only the answer to an instructor's command: anything else would go around the radio and the keys.
      if (s.framed || (s.radio && !s.radio.passes('down'))) return;
    }
    if (s.link && PlaybackAck.confirms(p) && !this.acksOut[id].isNew(p, bytes)) return;
    this.ingestPacket(id, bytes, p);
  }

  /** Answers to instructor commands: those act on the simulator and do not use the radio. */
  private offLink(s: TargetState, p: Packet): boolean {
    return p.kind === 'verification' && this.commanding[s.id].fromInstructor(p.commandId);
  }

  private ingestPacket(id: TargetId, bytes: Uint8Array, p: Packet) {
    const s = this.t[id];
    // The answer to the instructor is on no counter that the operators see.
    const own = this.offLink(s, p) || this.passedOver.has(bytes);
    this.logPacket('rx', id, bytes, summarize(p), own);
    const apid = KLSAT_TELEMETRY.stream(p);
    if (!own) { this.ifaces.packet(id, apid, bytes.length); this.packetStore.record(id, apid, bytes, p, this.now()); }
    const now = this.now();
    // Before the subscribers get the points: they get the clock with them.
    if (p.kind === 'housekeeping' && !p.playback) this.readClock(s, p, now);
    const added = this.history.ingest(id, p, now);
    if (p.kind === 'attitude' && p.playback) this.scheduleAttRetry(id);
    if (added.length) {
      if (this.bulk) this.bulk.push(...added);
      else for (const fn of this.appendListeners) { try { fn(id, added); } catch { /* a bad subscriber must not stop telemetry */ } }
    }
    const bootCount = s.tm.last('housekeeping')?.bootCount;
    const lostBefore = s.tm.packetsLost;
    if (own) s.tm.passOver(p); else s.tm.receive(p, now, added);
    if (p.kind === 'housekeeping' && !p.playback && (id === 'sim' || id === 'phone')) this.files.of(id).booted(p.bootCount);
    if (s.radio && !own) s.radio.frameReceived(apid, s.tm.packetsLost - lostBefore);
    switch (p.kind) {
      case 'housekeeping': if (!p.playback) this.onHousekeeping(s, p, bootCount, now); break;
      case 'gps': if (!p.playback) notePosition(s, p); break;
      case 'sensors': case 'craftStatus': case 'attitude': break;
      case 'imageChunk': this.onChunk(s, p); break;
      case 'verification': this.onVerification(s, p); break;
      default: this.event('unexpected_packet', id, p.kind);
    }
  }

  /** What a live housekeeping frame changes outside the telemetry itself; [bootCount] is that of the frame before it. */
  private onHousekeeping(s: TargetState, p: Housekeeping, bootCount: number | undefined, now: number) {
    // The hardware model starts whole again with the flight program.
    if (bootCount !== undefined && bootCount !== p.bootCount) s.faults.clear();
    this.autoRefreshList(s, now);
  }
  private readClock(s: TargetState, p: Housekeeping, now: number) {
    // Until the craft has the new schedule, its packets still have the mission clock of the old one. The time limit is for a lost answer.
    const sent = s.scheduleSent;
    if (sent && sent.ackAtMs === null && now - sent.sentAtMs < SCHEDULE_ACK_MS) return;
    s.clockAnchor = { realMs: now, missionS: p.missionElapsedS };
    let clock = this.clocks.get(s.id); if (!clock) this.clocks.set(s.id, clock = new MissionClock());
    clock.read(p.utcMs, p.missionElapsedS, sent ? { ...sent.schedule, sentAtMs: sent.sentAtMs } : null, now);
  }

  /**
   * True when the stored image list is missing or disagrees with housekeeping (newest image id or image count).
   * Housekeeping that has not arrived yet cannot disagree; a missing list counts as out of date.
   */
  private listOutOfDate(s: TargetState): boolean {
    const hk = s.tm.last('housekeeping'); if (!hk) return false;
    const cache = this.imageCaches[s.id];
    if (cache.listedAtMs() === null) return true;
    const list = cache.list();
    const newest = list.reduce((m, e) => Math.max(m, e.imageId), 0);
    return list.length !== hk.imageCount || newest !== hk.lastImageId;
  }
  /**
   * The ground refreshes the list itself: one LIST_IMAGES per housekeeping change (image count + newest id), never within
   * 10 s of the previous automatic one, and only when commands are permitted now (so in MISSION mode it waits for contact).
   */
  private autoRefreshList(s: TargetState, now: number) {
    if (s.id === 'replay') return; // a recording takes no commands
    if (!this.listOutOfDate(s)) { s.autoListKey = null; return; }
    const hk = s.tm.last('housekeeping')!;
    const key = `${hk.imageCount}/${hk.lastImageId}`;
    if (s.autoListKey === key) return;
    if (now - s.autoListAtMs < (this.opts.autoListMinMs ?? 10_000)) return;
    if (this.commanding[s.id].refusal(OPCODE.LIST_IMAGES, 'operator') !== null || this.commanding[s.id].holdRefusal(OPCODE.LIST_IMAGES, {}) !== null || this.linkRefusal(s.id, OPCODE.LIST_IMAGES, {}) !== null) return;
    s.autoListKey = key; s.autoListAtMs = now;
    this.command('operator', { type: 'command', name: 'LIST_IMAGES' }, { auto: true, target: s.id });
  }
  /** State of the stored list for the console: 'current', or why it is not and what the ground is doing about it. */
  private listStatus(s: TargetState): ImageListStatus {
    if (!this.listOutOfDate(s)) return 'current';
    if (this.commanding[s.id].refusal(OPCODE.LIST_IMAGES, 'operator') !== null || this.linkRefusal(s.id, OPCODE.LIST_IMAGES, {}) !== null) return 'waiting for contact';
    if (this.commanding[s.id].holdRefusal(OPCODE.LIST_IMAGES, {}) !== null) return 'commands on hold';
    return 'refreshing';
  }

  private onChunk(s: TargetState, c: ImageChunk) {
    let a = s.assemblies.get(c.imageId);
    if (!a || a.chunkCount !== c.chunkCount || a.totalLength !== c.totalLength || a.crc !== c.crc32) {
      a = { chunkCount: c.chunkCount, totalLength: c.totalLength, crc: c.crc32, chunks: new Map(), status: 'receiving', computed: null, detail: '', lastChunkAt: 0 };
      s.assemblies.set(c.imageId, a);
    }
    a.chunks.set(c.chunkIndex, fromHex(c.dataHex)); a.lastChunkAt = this.now(); a.lastChunkClock = this.clock(); if (a.status === 'incomplete') a.status = 'receiving';
    if (a.chunks.size >= a.chunkCount) this.finishImage(s, c.imageId, a);
  }
  private finishImage(s: TargetState, imageId: number, a: Assembly) {
    const parts: Uint8Array[] = [];
    for (let i = 0; i < a.chunkCount; i++) {
      const part = a.chunks.get(i);
      if (!part) { a.status = 'incomplete'; a.detail = `missing chunk ${i}`; return; }
      parts.push(part);
    }
    const total = parts.reduce((n, x) => n + x.length, 0);
    const data = new Uint8Array(total);
    let o = 0;
    for (const x of parts) { data.set(x, o); o += x.length; }
    const r = this.keepPicture(s, imageId, data, a.totalLength, a.crc);
    a.computed = r.computed;
    a.status = r.problem ? 'bad' : 'ok'; a.detail = r.problem ?? 'length and CRC-32 verified';
    this.event(a.status === 'ok' ? 'image_ok' : 'image_bad', s.id, { imageId, detail: a.detail, crc32: hex32(a.crc) });
  }

  /** Checks a picture that is complete against what the craft said of it, and keeps it when it is good. */
  private keepPicture(s: TargetState, imageId: number, data: Uint8Array, length: number, crc: number, capturedUtcMs?: number, capturedMissionMs?: number): { computed: number; problem: string | null } {
    const computed = crc32(data), listed = s.imageList.get(imageId);
    if (data.length !== length) return { computed, problem: `length ${data.length} != ${length}` };
    if (computed !== crc) return { computed, problem: `crc ${hex32(computed)} != ${hex32(crc)}` };
    if (listed && (listed.length !== data.length || listed.crc32 !== computed)) return { computed, problem: 'does not match LIST_IMAGES entry' };
    if (s.id !== 'replay') {
      const dir = join(this.missionDir, 'images', s.id);
      mkdirSync(dir, { recursive: true });
      // On the disk before anything says so: a craft that hears of it may delete its copy.
      writeDurably(join(dir, `${imageId}.jpg`), data);
    }
    const cache = this.imageCaches[s.id];
    cache.put(imageId, data, computed, listed?.capturedUtcMs ?? cache.capturedFor(imageId, computed) ?? capturedUtcMs ?? null, this.now(), capturedMissionMs);
    void this.resolveAttitudes(s.id);
    return { computed, problem: null };
  }

  private onVerification(s: TargetState, v: Verification) {
    if (s.id !== 'replay' && !this.commanding[s.id].find(v.commandId) && !this.commanding[s.id].fromInstructor(v.commandId)) this.security({ kind: 'unknown_command', level: 'caution', target: s.id, source: 'spacecraft link', text: `The spacecraft answered command ${v.commandId}, which is not in the log of this ground` });
    const rec = this.commanding[s.id].verify(verificationReport(v));
    // At once: the record can leave the command log before a console looks at the plan again.
    if ((s.id === 'sim' || s.id === 'phone') && this.plans[s.id].refresh()) this.saveRun();
    // A second copy that the spacecraft turns away is not a rejection of the command.
    (s.radio ?? s.contacts).commandAnswered(v.commandId, rec.stage === 'rejected' && rec.reason !== 'DUPLICATE');
    if (rec.opcode === OPCODE.SET_FAULT && rec.stage === 'completed' && !rec.duplicate) { if (rec.args.active) s.faults.add(rec.args.fault); else s.faults.delete(rec.args.fault); }
    if (v.payload.type === 'getImage') {
      const a = s.assemblies.get(v.payload.imageId);
      if (a && a.status === 'receiving') { a.status = 'incomplete'; a.detail = `${a.chunks.size}/${a.chunkCount} chunks`; }
      if (!a) s.assemblies.set(v.payload.imageId, { chunkCount: v.payload.chunkCount, totalLength: 0, crc: 0, chunks: new Map(), status: 'incomplete', computed: null, detail: 'no chunks received', lastChunkAt: 0 });
    }
    if (rec.auto && rec.opcode === OPCODE.GET_IMAGE && rec.stage === 'rejected' && rec.reason !== 'DUPLICATE' && (s.id === 'sim' || s.id === 'phone')) this.files.of(s.id).rejected(rec.args.imageId);
    if (v.payload.type === 'getImageFile' && !rec.duplicate && (s.id === 'sim' || s.id === 'phone') && this.filesOn(s)) {
      const sentBy = rec.auto || !rec.sentBy || !rec.sentAt ? null : { role: rec.sentBy, position: rec.sentAt };
      this.files.of(s.id).answered(s.hello.capabilities.files.entity, v.payload.imageId, v.payload.transaction, sentBy, rec.issuedAtMs);
    }
    if (v.payload.type === 'list') {
      for (const e of v.payload.images) s.imageList.set(e.imageId, e);
      this.imageCaches[s.id].setList(v.payload.images, this.now(), (ms) => captureMissionMs(s, ms));
      void this.resolveAttitudes(s.id);
    }
    this.event('verification', s.id, { commandId: v.commandId, stage: rec.stage, reason: rec.reason });
  }

  // ---------- commands ----------
  private holdView(id: TargetId): View['commandHold'] {
    const { hold } = this.commanding[id], { space, framed } = this.t[id];
    return hold && space && framed ? { ...hold, withCop1: space.link.pending } : hold;
  }
  /** The last report of the craft can be older than the change from the cable to the radio path. */
  private linkModeOf(s: TargetState) { return s.radio?.isOnRadio ? 'MISSION' : s.tm.linkMode(); }
  private commandLink(id: TargetId): CommandLink {
    const s = this.t[id];
    const disabled = id === 'bench' || id === 'hackrf' ? 'SignalBench is receive-only' : id === 'replay' ? 'replay: commands are disabled, the console shows a recording' : null;
    return { disabled, connected: !!s.link && !!s.hello, linkMode: this.linkModeOf(s), inContact: s.tm.contact().yes || this.canCallUp(s) };
  }
  /**
   * A craft that says `listensAlways` takes authenticated frames at any time and then answers for a while, whatever its contact
   * list says (PROTOCOL.md). A command to it needs only a station that sees it.
   */
  private canCallUp(s: TargetState): boolean {
    return s.framed && s.hello.capabilities.link.listensAlways === true && !!s.radio?.isInView;
  }
  /** From this age on telemetry counts as old. On a slow downlink a packet waits for the frames before it. */
  private staleAfterMs(id: TargetId): number { return this.frameStaleMs + (this.t[id]?.radio?.answerDelayMs ?? 0); }
  private telemetryFor(id: TargetId): TargetState['tm'] {
    return new TargetTelemetry(KLSAT_TELEMETRY, {
      now: () => this.now(), staleAfterMs: () => this.staleAfterMs(id), configuredLinkMode: () => this.linkModeConfigured,
      event: (kind, detail) => this.event(kind, id, detail), everyKindIsFrame: id === 'bench' || id === 'hackrf',
    });
  }
  private commandingFor(id: TargetId, saved?: CommandingSnapshot<Command>): Commanding<Command> {
    return new Commanding(id, KLSAT_COMMANDS, {
      now: () => this.now(), nextId: () => this.commandIds.next(), link: () => this.commandLink(id),
      prepare: (cmd, rec) => { if (cmd.opcode === OPCODE.GET_IMAGE) this.askForMissing(this.t[id], cmd, rec); },
      send: (bytes, cmd) => {
        const s = this.t[id];
        if (!INSTRUCTOR_OPS.has(cmd.opcode) && !this.commanding[id].find(cmd.commandId)?.auto) (s.radio ?? s.contacts).commandSent(cmd.commandId);
        if (id === 'sim' || id === 'phone') {
          this.linkDeadlines.set(cmd.commandId, this.clock() + NO_RESPONSE_MS);
          for (const [old, until] of this.linkDeadlines) if (until < this.clock()) this.linkDeadlines.delete(old);
        }
        // The instructor's commands are not part of the simulated ground segment.
        if (this.network && (id === 'sim' || id === 'phone') && !INSTRUCTOR_OPS.has(cmd.opcode)) {
          if (!this.network.send(id, bytes, this.now(), s.link)) this.neverSent(id, cmd.commandId, 'the operations machine is off');
        } else this.uplink(id, bytes, s.link);
      },
      linkRefusal: (rec) => this.linkRefusal(id, rec.opcode, rec.args, rec.expedited),
      linkBlocked: (rec) => this.securityBlock(id, rec.opcode, rec.args),
      planRefusal: (rec) => (id === 'sim' || id === 'phone' ? this.plans[id].refusal(plannedPart(rec)) : null),
      resendRefusal: (rec) => (id === 'sim' || id === 'phone' ? this.plans[id].resendRefusal(rec.commandId) : null),
      planned: (rec) => {
        // Nobody plans what the ground asks for by itself or what the instructor does to the simulator.
        if ((id !== 'sim' && id !== 'phone') || rec.auto || rec.channel === 'instructor') return null;
        return this.plans[id].sent(plannedPart(rec), rec.commandId);
      },
      // saved at once: after a crash a sent command could not be resent or matched to its verification, and a hold must stay in force
      event: (kind, detail) => {
        this.event(kind, id, detail);
        if (kind === 'command_hold') {
          const placed = detail.action === 'place';
          this.security({ kind: placed ? 'hold_placed' : 'hold_lifted', level: 'info', target: id, source: `${detail.role} at ${detail.position}`, text: `Command hold ${placed ? 'placed' : 'lifted'}${detail.reason ? `: ${detail.reason}` : ''}` });
        } else {
          const a = this.commanding[id].attempts.at(-1)!, r = attemptReport(a, id);
          if (r) this.security(r);
          // Making the spacecraft safe needs no plan.
          const off = KLSAT_COMMANDS.neverHeld(OPCODE[a.name as keyof typeof OPCODE], a.args) ? null : offPlanReport(a, id);
          if (off) this.security(off);
        }
        this.saveRun();
      },
    }, saved);
  }
  /** A command of this ground that was lost and surely never left, so a planned one may go again. */
  private neverSent(id: TargetId, commandId: number, reason: string) {
    this.commanding[id].transported(commandId, 'not-sent', reason);
    this.event('uplink_lost', id, { commandId, reason });
    this.saveRun();
  }
  /** A command reaches the transmitter. Since it left mission control, the craft can be gone or another one can have taken the connection. */
  private uplink(id: TargetId, bytes: Uint8Array, link: unknown) {
    const s = this.t[id];
    let cmd: Command;
    try { cmd = decode(bytes) as Command; } catch (e) {
      if (!(e instanceof CodecError)) throw e;
      this.event('uplink_lost', id, { reason: `not a command: ${e.message}` });
      return;
    }
    // The transmitter sends whatever the network delivers, also a second copy of an old command when the machines do not drop copies.
    // Commands to the simulator are not part of the simulated ground.
    const own = link !== undefined;
    if (link === undefined) {
      if (INSTRUCTOR_OPS.has(cmd.opcode)) { this.event('uplink_lost', id, { commandId: cmd.commandId, reason: 'not a command for the spacecraft' }); return; }
      if (s.link && !s.hello) { this.event('uplink_lost', id, { commandId: cmd.commandId, reason: 'the craft has not said hello' }); return; }
      link = s.link;
    }
    if (!s.link || s.link !== link) {
      const reason = s.link ? 'the connection changed' : 'no connection to the craft';
      // Another copy of a bundle can still go out, unless the network drops copies.
      if (own && (!this.network || this.network.protection.dropCopies)) this.neverSent(id, cmd.commandId, reason);
      else this.event('uplink_lost', id, { commandId: cmd.commandId, reason });
      return;
    }
    if (s.framed && s.space && !INSTRUCTOR_OPS.has(cmd.opcode)) {
      // Refused here, it was not transmitted, so it is no traffic either.
      if (this.uplinkFramed(s, s.space.link, cmd, bytes, own)) return;
    } else if (!s.radio || INSTRUCTOR_OPS.has(cmd.opcode) || s.radio.passes('up')) s.link.send(bytes);
    // The counters are on every console. An instructor's command would show there as traffic that no operator sent.
    if (!INSTRUCTOR_OPS.has(cmd.opcode)) this.ifaces.tx(id, bytes.length, true);
    this.logPacket('tx', id, bytes, summarize(cmd), INSTRUCTOR_OPS.has(cmd.opcode));
  }
  /**
   * When the last sign of life of a GET_IMAGE arrived: a picture takes longer than the answer to other commands. The craft sends
   * accepted pictures one after the other, so pieces of a picture asked for earlier count for one that waits for its turn. Pieces of
   * a picture asked for later do not: they show that this one is finished or lost.
   */
  private pictureProgressAt(s: TargetState, rec: CommandRecord, time: 'lastChunkAt' | 'lastChunkClock' = 'lastChunkAt'): number | null {
    if (rec.opcode !== OPCODE.GET_IMAGE) return null;
    let at = s.assemblies.get(rec.args.imageId)?.[time] ?? 0;
    if (s.id === 'sim' || s.id === 'phone') at = Math.max(at, this.files.of(s.id).progressAt(rec.args.imageId, time === 'lastChunkAt' ? 'wall' : 'clock') ?? 0);
    if (rec.stage === 'accepted') for (const [imageId, a] of s.assemblies) {
      const asked = this.commanding[s.id].records.findLast((r) => r.opcode === OPCODE.GET_IMAGE && r.args.imageId === imageId && r.stage !== 'refused' && r.stage !== 'rejected');
      if (!asked || asked.commandId <= rec.commandId) at = Math.max(at, a[time] ?? 0);
    }
    return at || null;
  }
  private queueFor(id: SentTarget, saved?: QueueSnapshot): CommandQueue<Command> {
    return new CommandQueue(KLSAT_COMMANDS, this.commanding[id], {
      now: () => this.now(), clock: () => this.clock(), link: () => this.commandLink(id), fresh: () => this.t[id].tm.contact().fresh,
      linkWait: (opcode, args) => this.securityBlock(id, opcode, args) ?? this.linkRefusal(id, opcode, args),
      progressAt: (rec) => this.pictureProgressAt(this.t[id], rec, 'lastChunkClock'),
      event: (detail) => {
        this.event('command_queue', id, detail);
        const r = queueReport(detail, id); if (r) this.security(r);
        this.saveRun();
      },
    }, saved);
  }
  private plansFor(id: SentTarget, saved?: PassPlansSnapshot): PassPlans<Command> {
    const schedule = () => this.t[id].scheduleSent?.schedule ?? this.schedule;
    return new PassPlans(KLSAT_COMMANDS, {
      // Before the first upload the mission stands at its start.
      now: () => schedule().startUtcMs + (this.t[id].scheduleSent ? this.estClockS(this.t[id]).s ?? 0 : 0) * 1000,
      windows: () => scheduleWindows(schedule()),
      record: (commandId) => this.commanding[id].find(commandId),
    }, saved);
  }
  private handlePlan(role: Role, position: ConsolePosition, m: Extract<ClientMessage, { type: 'command_plan' }>, target?: TargetId): string | null {
    const id = target ?? this.selected; if (!id) return 'no target selected';
    if (id !== 'sim' && id !== 'phone') return this.commandLink(id).disabled;
    const r = this.plans[id].act(role, position, m);
    if ('refused' in r) {
      if (r.report) this.security({ ...r.report, target: id });
      return r.refused;
    }
    this.event('command_plan', id, { passId: m.passId, ...r.change });
    this.saveRun();
    return null;
  }
  /** Whether only commands of the approved plan may go out in a pass. Commands that make the spacecraft safe always may. */
  setPlanEnforced(id: SentTarget, on: boolean) {
    if (this.plans[id].enforced === on) return;
    this.plans[id].enforced = on;
    this.event('plan_enforced', id, { on });
    this.saveRun();
  }
  /** The plan of one pass with every change, for a console that shows it. */
  commandPlan(id: SentTarget, passId: string) { return this.plans[id].plan(passId); }
  /** The passes of the uploaded schedule in mission time, with what ties mission time to the time of this computer. Null before an upload. */
  passRecord(id: SentTarget): PassRecord | null {
    const s = this.t[id], sent = s.scheduleSent; if (!sent) return null;
    return {
      startUtcMs: sent.schedule.startUtcMs, rate: sent.schedule.rate, sentAtMs: sent.sentAtMs, ackAtMs: sent.ackAtMs,
      nowMs: this.plans[id].view().nowMs, passes: this.plans[id].passes(), contacts: s.radio || s.radioSaved ? this.contactsOf(s, Infinity).filter((c) => c.id > ((c.site && sent.siteContactsBefore?.[c.site]) || (sent.contactsBefore ?? 0))) : null, endedAtMs: null,
    };
  }
  /** The passes flown before the instructor moved the mission time, by schedule, then those of the present one. */
  passRecords(id: SentTarget): PassRecord[] {
    const now = this.passRecord(id); if (!now) return [];
    const s = this.t[id], kept = new Map((s.radio || s.radioSaved ? this.contactsOf(s, Infinity) : []).map((c) => [c.id, c]));
    // The recorder still counts late answers to commands. It keeps fewer contacts than there can be here.
    return [...this.earlier[id].map((e): PassRecord => ({ ...e, contacts: e.contacts?.map((c) => kept.get(c.id) ?? { ...c, open: false }) ?? null })), now];
  }
  /** Before a schedule that only moves the time replaces the present one: keeps the passes that began. */
  private keepPasses(id: SentTarget): void {
    const r = this.passRecord(id), sent = this.t[id].scheduleSent; if (!r || !sent) return;
    const passes = r.passes.filter((p) => p.startMs < r.nowMs); if (!passes.length) return;
    this.earlier[id].push({ ...r, passes, endedAtMs: this.now() });
    this.earlier[id].splice(0, this.earlier[id].length - EARLIER_KEPT);
  }
  /** The last contact of each further site that is over, as `contactsBefore` for the first one. */
  private siteContactsBefore(s: TargetState): { siteContactsBefore?: Record<string, number> } {
    const over = this.contactsOf(s).filter((c) => c.site && !c.open).reverse();
    return over.length ? { siteContactsBefore: Object.fromEntries(over.map((c) => [c.site!, c.id])) } : {};
  }
  private handleQueue(role: Role, position: ConsolePosition, m: Extract<ClientMessage, { type: 'command_queue' }>, target?: TargetId): string | null {
    const id = target ?? this.selected; if (!id) return 'no target selected';
    if (id !== 'sim' && id !== 'phone') return this.commandLink(id).disabled;
    return this.queues[id].act(role, position, m);
  }
  /** GET_IMAGE asks only for the chunks that are missing when part of the image is here and the craft can send a part. */
  private askForMissing(s: TargetState, cmd: Command, rec: CommandRecord) {
    const imageId = rec.args.imageId; const a = s.assemblies.get(imageId);
    const files = s.id === 'sim' || s.id === 'phone' ? this.files.of(s.id) : null;
    if (files && !rec.auto) files.personAsked(imageId);
    // By file the whole picture is asked for; a transfer that runs keeps its number.
    if (this.filesOn(s)) { s.assemblies.delete(imageId); return; }
    files?.forgetImage(imageId);
    const ranges = a && (a.status === 'incomplete' || a.status === 'receiving') && s.hello?.capabilities?.imageRanges === true ? missingRanges(a.chunks, a.chunkCount) : null;
    if (a && ranges) {
      cmd.imageRanges = ranges; rec.args.chunks = ranges.reduce((n, r) => n + r[1], 0);
      a.status = 'receiving'; a.detail = ''; a.askedAt = cmd.utcMs;
    } else s.assemblies.delete(imageId);
  }

  // ---------- console positions ----------
  consoleOpen(key: object, position: ConsolePosition, role: Role = 'operator') { this.consolePos.set(key, position); this.consoleRole.set(key, role); }
  consoleClosed(key: object) { this.replayViewers.delete(key); this.consolePos.delete(key); this.consoleRole.delete(key); }
  /** A console changed its position; the change goes in the event log. */
  consoleSetPosition(key: object, position: ConsolePosition) {
    if (this.consolePos.get(key) === position) return;
    this.consolePos.set(key, position);
  }
  private positionConnected(p: PositionId): boolean { for (const v of this.consolePos.values()) if (v === p) return true; return false; }

  /** A position's GO / NO-GO report (or 'none' to withdraw it). The positions table says which positions report. */
  setGoStatus(position: ConsolePosition, status: GoStatus, target?: TargetId): string | null {
    const id = target ?? this.selected; if (!id) return 'no target selected';
    if (status !== 'GO' && status !== 'NO-GO' && status !== 'none') return 'bad status';
    if (!POSITIONS[position].reports) return `${position} does not report GO / NO-GO`;
    this.boards[id].set(position, status, this.now());
    this.event('sys_event', id, { kind: 'POLL', level: status === 'NO-GO' ? 'caution' : 'info', tag: 'go', text: `${position} ${status === 'none' ? 'report withdrawn' : status}`, position });
    return null;
  }
  /** FLIGHT resets the board to no report and logs the poll. */
  pollBoard(role: Role, position: ConsolePosition, target?: TargetId): string | null {
    if (position !== 'FLIGHT' && !(role === 'instructor' && position !== 'WALL')) return 'only the FLIGHT position may poll';
    const id = target ?? this.selected; if (!id) return 'no target selected';
    const now = this.now();
    this.boards[id].poll(now); this.polledAt[id] = now;
    this.event('sys_event', id, { kind: 'POLL', level: 'info', tag: 'poll', text: `Flight polled the stations (${position})`, position });
    return null;
  }

  command(role: Role, m: ClientMessage, opts: CommandOptions & { target?: TargetId } = {}): CommandRecord | null {
    const id = opts.target ?? this.selected;
    if (!id) { this.notices.push('no target selected'); return null; }
    const rec = this.commanding[id].issue(role, m, opts);
    if (rec && rec.stage !== 'refused') {
      const { channel, value, durationS } = rec.args;
      if (rec.opcode === OPCODE.SET_OVERRIDE) this.t[id].overrides.set(channel, { value, expiresAtMs: rec.issuedAtMs + durationS * 1000 });
      if (rec.opcode === OPCODE.CLEAR_OVERRIDE) this.t[id].overrides.delete(channel);
    }
    return rec;
  }

  resend(role: Role, commandId: number, position: ConsolePosition = 'FLIGHT', target?: TargetId, holdOverride?: string): Resend | null {
    const id = target ?? this.selected;
    return id ? this.commanding[id].resend(role, commandId, position, holdOverride) : null;
  }

  // ---------- schedule operations ----------
  /**
   * [moved]: a schedule that only moves the clock. It goes out in the link mode it has, and one that waits to be sent keeps waiting.
   * [keeps]: the passes flown until now stay in the list. An upload starts it again.
   */
  sendSchedule(id?: TargetId, moved?: DemoResult, source = 'time set by the instructor', keeps = false): boolean {
    const target = id ?? this.selected;
    if (!target) return false;
    const s = this.t[target];
    if (!s.link || !s.hello) return false;
    const isOrdered = !moved && !!this.pending;
    // A craft that comes later takes up the mission time of the one that runs.
    const other = moved || this.pending ? null : this.otherRunning(target);
    if (other) return this.setTime(other.utcMs, other.rate, target, 'follows', this.linkModeConfigured) === null;
    if (moved) {
      this.schedule = moved.schedule; this.scheduleMeta = moved.meta; this.scheduleSource = source;
    } else if (this.pending) {
      this.schedule = this.pending.schedule; this.scheduleMeta = this.pending.meta; this.scheduleSource = 'generated by instructor'; this.pending = null;
    }
    // The schedule may be made for another craft. One with an orbit of its own gets it anew, for the same moment.
    if (!moved && this.opts.orbits && this.scheduleMeta.generator === 'ootk-live' && this.schedule.tle?.join() !== this.orbitOf(target).join()) {
      const isSent = this.setTime(this.schedule.startUtcMs, this.schedule.rate, target, 'orbit', this.linkModeConfigured) === null;
      if (isSent && isOrdered) this.takeOtherAlong(target, false);
      return isSent;
    }
    this.schedule.missionId = this.missionId;
    if (!moved) this.schedule.linkMode = this.linkModeConfigured;
    if (target === 'sim' || target === 'phone') { if (keeps) this.keepPasses(target); else this.earlier[target] = []; }
    // A copy: what was sent to a craft stays what it got.
    const sched = structuredClone(this.schedule);
    s.scheduleSent = { sentAtMs: this.now(), ackAtMs: null, missionId: this.missionId, schedule: sched, meta: this.scheduleMeta, contactsBefore: s.contacts.records().find((c) => !c.open)?.id, ...this.siteContactsBefore(s) };
    s.clockAnchor = { realMs: this.now(), missionS: 0 }; s.positions = [];
    if (target === 'sim' || target === 'phone') for (const plan of this.plans[target].scheduleSent(!!moved)) this.append('plans.jsonl', JSON.stringify({ target, ...plan }));
    { const j = JSON.stringify(sched); s.link.send(j); this.ifaces.tx(s.id, j.length, false); }
    this.writeMissionConfig();
    this.event('schedule_sent', target, { rate: sched.rate, startUtcMs: sched.startUtcMs, linkMode: sched.linkMode, events: sched.events.length, validForS: sched.validForS, sentAtMs: s.scheduleSent.sentAtMs });
    this.saveRun();
    if (isOrdered) this.takeOtherAlong(target, false);
    return true;
  }

  /**
   * Starts the craft's mission clock at [utcMs]: the orbit, the light and the passes are those of that moment. Another craft
   * that shares the dishes goes along, unless this call is about that one, or only extends a schedule.
   */
  private setTime(utcMs: unknown, rate: unknown, target = this.selected, how: 'set' | 'extended' | 'follows' | 'orbit' = 'set', mode?: 'MISSION' | 'ENGINEERING', keeps = how === 'set' || how === 'extended'): string | null {
    const s = target && this.t[target];
    if ((target !== 'sim' && target !== 'phone') || !s || !s.link || !s.hello) return 'no connected target selected';
    if (typeof utcMs !== 'number' || !(Math.abs(utcMs - this.now()) <= MAX_TIME_SHIFT_MS)) return 'the time must be within one year of today';
    if (typeof rate !== 'number' || !(rate >= 1 && rate <= MAX_RATE)) return `the rate must be between 1 and ${MAX_RATE}`;
    const soc = s.tm.last('housekeeping')?.channels[0]?.simulated;
    // The craft keeps the link it has. It may not have reported the one of the last schedule yet, or cannot because it is out of contact.
    const last = s.scheduleSent, reported = !last || (last.ackAtMs !== null && (s.tm.receivedAt('housekeeping') ?? 0) > last.ackAtMs);
    const linkMode = mode ?? (reported ? s.tm.linkMode() : last.schedule.linkMode) ?? this.linkModeConfigured;
    let made: DemoResult;
    try {
      made = buildEnduranceSchedule({
        missionId: this.missionId, tle: this.orbitOf(target), startMs: utcMs, hours: 12, rate, linkMode, station: this.scheduleMeta.station ?? DEFAULT_STATION, ...this.furtherStations(),
        power: { ...DEFAULT_POWER, ...(typeof soc === 'number' && Number.isFinite(soc) ? { initialSocPct: soc } : {}) },
        label: 'Time set by the instructor: genuine passes, eclipses and ground track from that moment',
      });
      if (how !== 'orbit') made.schedule.keepState = true;
    } catch (e) { return `the time cannot be set: ${(e as Error).message}`; }
    this.event(how === 'extended' ? 'time_extended' : 'time_set', target, { utcMs, rate });
    const before = s.scheduleSent;
    if (!this.sendSchedule(target, made, how === 'follows' ? 'mission time of the other spacecraft' : how === 'orbit' ? 'orbit of this spacecraft' : undefined, keeps)) return 'no connected target selected';
    if (how === 'set') this.takeOtherAlong(target, true);
    if (how === 'extended' && before) s.scheduleSent!.runningSinceUtcMs = before.runningSinceUtcMs ?? before.schedule.startUtcMs;
    return null;
  }

  /** A schedule that set the time is extended shortly before it ends (at rate 60 after 12 minutes), or the craft would refuse commands. */
  timeTick(): void {
    for (const id of ['sim', 'phone'] as const) {
      const s = this.t[id], sched = s.scheduleSent?.schedule, clockS = this.estClockS(s).s;
      if (!sched?.keepState || clockS === null || !s.link || !s.hello || (sched.validForS - clockS) / sched.rate > EXTEND_BEFORE_S) continue;
      if (this.now() - s.scheduleSent!.sentAtMs < EXTEND_BEFORE_S * 1000) continue;
      this.setTime(sched.startUtcMs + clockS * 1000, sched.rate, id, 'extended');
    }
  }

  // ---------- equipment of the modeled ground station ----------
  private isStationMessage(m: ClientMessage): m is StationMessage {
    return m.type === 'station_switch' || m.type === 'station_dish' || m.type === 'station_load' || m.type === 'station_select' || m.type === 'station_relay' || m.type === 'station_assign' || m.type === 'station_fault' || m.type === 'station_rain';
  }
  private handleStation(role: Role, position: ConsolePosition, m: StationMessage, isReplay: boolean): string | null {
    const isInstructorOnly = m.type === 'station_fault' || m.type === 'station_rain';
    if (position === 'WALL' || (isInstructorOnly ? role !== 'instructor' : !mayOperateStation(role, position))) {
      this.security({ kind: 'authority_refused', level: 'caution', target: null, source: `${role} at ${position}`, text: isInstructorOnly ? 'Tried an instructor action without the authority' : 'Tried to operate the ground station without the authority' });
      if (position === 'WALL') return 'the wall display is read-only';
      return isInstructorOnly ? 'instructor only' : 'the ground station belongs to COMMS, FLIGHT or the instructor';
    }
    if (isReplay) return 'a replay has no ground station to operate';
    const id = m.target ?? this.selected;
    const radio = id === 'sim' || id === 'phone' ? this.t[id].radio : null;
    if (!radio || !id) return 'no modeled ground station for this target';
    const refusal = this.applyStation(radio, m);
    if (refusal) return refusal;
    this.event(m.type, id, { ...m, role, position });
    this.saveRun();
    return null;
  }
  private applyStation(radio: RadioLink, m: StationMessage): string | null {
    const bad = 'bad arguments';
    const shed = (device: SiteDevice) => {
      const load = radio.station.power.shedLoadOf(device);
      return load === null ? null : `the ${load} load is off`;
    };
    switch (m.type) {
      case 'station_switch': {
        if (!STATION_SWITCHES.includes(m.device) || typeof m.on !== 'boolean') return bad;
        const off = m.device !== 'mute' && m.on ? shed(m.device) : null;
        if (off) return off;
        return radio.operate((s) => s.setSwitch(m.device, m.on)) ? null : 'the power amplifier does not start without the frequency converter';
      }
      case 'station_load':
        if (typeof m.load !== 'string' || typeof m.on !== 'boolean') return bad;
        return radio.operate((s) => s.power.setLoad(m.load, m.on)) ? null : bad;
      case 'station_select':
        if (typeof m.site !== 'string') return bad;
        try { radio.selectSite(m.site); return null; } catch (e) { if (e instanceof RangeError) return 'there is no such ground site'; throw e; }
      case 'station_relay':
        if (m.relay !== null && typeof m.relay !== 'string') return bad;
        try { radio.selectRelay(m.relay); return null; } catch (e) { if (e instanceof RangeError) return 'there is no such relay spacecraft'; throw e; }
      case 'station_assign':
        if (typeof m.site !== 'string') return bad;
        try { radio.assignSite(m.site); return null; } catch (e) { if (e instanceof RangeError) return 'there is no such ground site'; throw e; }
      case 'station_dish':
        if (m.mode !== 'stow' && m.mode !== 'track') return bad;
        return shed('pedestal') ?? (radio.operate((s) => s.setDishMode(m.mode)) ? null : 'the dish control does not answer');
      case 'station_fault':
        if (!STATION_FAULTS.includes(m.fault) || typeof m.active !== 'boolean') return bad;
        radio.operate((s) => s.setFault(m.fault, m.active));
        return null;
      case 'station_rain': {
        if (m.action === 'stop') { radio.operate((s) => s.weather.stop()); return null; }
        if (m.action !== 'start' || [m.durationS, m.peakMmH].some((v) => v !== undefined && !Number.isFinite(v))) return bad;
        const durationMs = (m.durationS ?? DEFAULT_SHOWER.durationMs / 1000) * 1000;
        const scale = durationMs / DEFAULT_SHOWER.durationMs;
        const shower = { durationMs, peakMmH: m.peakMmH ?? DEFAULT_SHOWER.peakMmH, riseMs: DEFAULT_SHOWER.riseMs * scale, fallMs: DEFAULT_SHOWER.fallMs * scale };
        try { radio.operate((s) => s.weather.start(shower)); return null; } catch (e) { if (e instanceof RangeError) return bad; throw e; }
      }
    }
  }

  handleInstructor(m: ClientMessage): string | null {
    switch (m.type) {
      case 'link_reset': return m.target === 'sim' || m.target === 'phone' ? this.resetLink(m.target) : 'bad arguments';
      case 'link_plain': return this.plainLink(m.target, m.on);
      case 'link_mode':
        this.linkModeConfigured = m.mode;
        this.schedule.linkMode = m.mode;
        this.writeMissionConfig();
        this.event('link_mode_set', undefined, { mode: m.mode });
        this.saveRun();
        // The protocol carries the link mode only inside the schedule, so applying it re-sends the schedule.
        if (this.selected && this.t[this.selected].link) this.sendSchedule(this.selected);
        return null;
      case 'schedule_generate': {
        const o = m.options ?? {};
        try {
          const station = { ...(this.scheduleMeta.station ?? DEFAULT_STATION) };
          if (o.latDeg !== undefined) station.latDeg = o.latDeg;
          if (o.lonDeg !== undefined) station.lonDeg = o.lonDeg;
          if (o.altM !== undefined) station.altM = o.altM;
          if (o.maskDeg !== undefined) station.maskDeg = o.maskDeg;
          const r = o.fixture === 'timer'
            ? timerFixtureSchedule(this.missionId, this.now())
            : buildDemoSchedule({ missionId: this.missionId, station, ...this.furtherStations(), rate: o.rate, fromMs: o.fromIso ? Date.parse(o.fromIso) : undefined, linkMode: o.linkMode ?? this.linkModeConfigured });
          this.pending = r;
          this.event('schedule_generated', undefined, { generator: r.meta.generator, rate: r.schedule.rate });
          return null;
        } catch (e) { return `schedule generation failed: ${(e as Error).message}`; }
      }
      case 'time_set': return this.setTime(m.utcMs, m.rate ?? 1);
      case 'schedule_load_bundled':
        this.pending = this.loadBundled();
        this.event('schedule_loaded_bundled');
        return null;
      case 'schedule_send':
        return this.sendSchedule() ? null : 'no connected target selected';
      case 'export_evidence': this.exportEvidence(); return null;
      default: return null;
    }
  }

  exportEvidence(): string {
    const stamp = new Date(this.now()).toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
    const dir = join(this.missionDir, `evidence-${stamp}`);
    mkdirSync(join(dir, 'images'), { recursive: true });
    for (const f of ['packets.jsonl', 'events.jsonl', 'mission.json', 'tracking.jsonl']) if (existsSync(join(this.missionDir, f))) copyFileSync(join(this.missionDir, f), join(dir, f));
    for (const id of TARGETS) {
      const src = join(this.missionDir, 'images', id);
      if (existsSync(src)) {
        mkdirSync(join(dir, 'images', id), { recursive: true });
        for (const f of readdirSync(src)) copyFileSync(join(src, f), join(dir, 'images', id, f));
      }
    }
    writeFileSync(join(dir, 'history.csv'), this.historyCsv());
    writeFileSync(join(dir, 'commands.json'), JSON.stringify(Object.fromEntries(TARGETS.map((id) => [id, this.commanding[id].records])), null, 1));
    writeFileSync(join(dir, 'summary.json'), JSON.stringify({
      missionId: this.missionId, exportedUtc: new Date(this.now()).toISOString(),
      targets: Object.fromEntries([...TARGETS, 'replay' as TargetId].map((id) => [id, {
        hello: this.t[id].hello, sequenceGaps: this.t[id].tm.sequenceGaps, packetsLost: this.t[id].tm.packetsLost, playbackFrames: this.t[id].tm.recorded.length,
        images: [...this.t[id].assemblies].map(([imageId, a]) => ({ imageId, status: a.status, detail: a.detail, crc32: hex32(a.crc) })),
        scheduleAcked: this.t[id].scheduleSent?.ackAtMs != null,
      }])),
    }, null, 1));
    this.lastExport = dir;
    this.event('evidence_exported', undefined, { dir });
    return dir;
  }

  /** Every point of every channel, long format: target,channel,unit,utcMs,utcIso,value,playback. */
  historyCsv(): string {
    const rows = ['target,channel,unit,utcMs,utcIso,value,playback,missionUtc'];
    const mission = (id: string, t: number) => { const at = this.clocks.get(id)?.at(t); return at === null || at === undefined ? '' : new Date(Math.round(at)).toISOString(); };
    for (const id of TARGETS) {
      for (const r of this.history.query(id, channelCatalog().map((c) => c.id), -Infinity, Infinity, Infinity)) {
        for (let i = 0; i < r.t.length; i++) {
          rows.push(`${id},${r.id},${r.unit},${r.t[i]},${new Date(r.t[i]).toISOString()},${r.v[i]},${r.pb[i]},${mission(id, r.t[i])}`);
        }
      }
    }
    return rows.join('\n') + '\n';
  }

  // ---------- console input ----------
  private stationControl(role: Role, position: ConsolePosition, replay: boolean) {
    return !replay && position !== 'WALL' && (position === 'FLIGHT' || position === 'COMMS' || role === 'instructor');
  }

  handleMessage(role: Role, m: ClientMessage, position: ConsolePosition = 'FLIGHT', key?: object): string | null {
    // The wall display is read-only: it can not select, acknowledge, command or poll.
    // A console that views the replay acts on the replay target (which refuses commands); every other console acts on the live target.
    const eff: TargetId | undefined = key && this.replayViewers.has(key) && this.replay.open ? 'replay' : undefined;
    if (this.isStationMessage(m)) return this.handleStation(role, position, m, eff === 'replay');
    // before the wall display branch, which treats what it gets as a command
    if (m.type === 'cop1' || m.type === 'linkSecurity') return this.handleLink(role, position, m, eff);
    if (m.type === 'incident') return this.handleIncident(role, position, m);
    if (m.type === 'finding') return this.handleFinding(role, position, m, eff ?? this.selected);
    if (m.type === 'command_plan') return this.handlePlan(role, position, m, eff);
    if (m.type === 'file_action') return this.handleFileAction(role, position, m, eff);
    if (position === 'WALL') {
      // the try is still logged: a wall display that sends commands is something security must see
      if (role === 'operator' && this.selected) {
        if (m.type === 'resend') this.resend(role, m.commandId, position, eff); else if (m.type === 'command_queue') this.handleQueue(role, position, m, eff); else this.command(role, m, { position, target: eff });
      }
      return 'the wall display is read-only';
    }
    switch (m.type) {
      case 'station_mode': {
        if (!this.stationControl(role, position, eff === 'replay')) return 'Select a receiver from a live Flight or Comms console.';
        if (!this.opts.station?.select || !['bench', 'hackrf', 'off'].includes(m.mode)) return 'Invalid downlink selection';
        if (m.mode !== 'off') {
          const error = this.opts.station.view().status === 'connected' ? null : this.opts.station.open(m.mode);
          if (error) return error;
          this.selected = m.mode;
        } else if (this.selected === 'bench' || this.selected === 'hackrf') {
          this.selected = TARGETS.find(id => !!this.t[id].link && !!this.t[id].hello) ?? null;
        }
        this.opts.station.select(m.mode);
        this.event('station_mode', this.selected ?? undefined, { mode: m.mode });
        return null;
      }
      case 'station_open':
        if (!this.stationControl(role, position, eff === 'replay')) return 'Open SignalBench from a live Flight or Comms console.';
        return this.opts.station ? this.opts.station.open() : 'SignalBench is unavailable on this server.';
      case 'iface_disconnect': case 'iface_reset': return this.interfaceAction(role, m);
      case 'set_position': return null; // handled per connection by the server (consoleSetPosition)
      case 'go_status': return this.setGoStatus(position, m.status, eff);
      case 'poll': return this.pollBoard(role, position, eff);
      case 'select':
        if (m.target === 'replay') {
          // viewing the recording is a choice of this console only
          if (!this.replay.open) return 'no replay open';
          if (key) this.replayViewers.add(key);
          return null;
        }
        if (m.target !== this.selected && onlyObserves(role, position)) return `the ${position} position may not change the target`;
        if (key) this.replayViewers.delete(key);
        this.selected = m.target; this.event('select', m.target ?? undefined);
        return null;
      case 'new_token':
        if (onlyObserves(role, position)) return `the ${position} position may not make a pairing token`;
        this.tokens.regenerate();
        this.security({ kind: 'token_replaced', level: 'info', target: null, source: `${role} at ${position}`, text: 'Made a new pairing token' });
        return null;
      case 'ack_caution': {
        if (onlyObserves(role, position)) return `the ${position} position may not acknowledge the master caution`;
        const id = eff ?? this.selected; if (!id) return null;
        const now = this.now();
        const items = this.sysMon[id].view(now, []).master.items;
        const n = this.acks[id].ack(items, role, now, position);
        if (n > 0) this.event('sys_event', id, { kind: 'ACK', level: 'info', tag: 'ack', text: `Master caution acknowledged by ${role} at ${position} (${n} ${n === 1 ? 'item' : 'items'})`, role, position });
        return null;
      }
      case 'command': {
        if (m.expedited !== undefined && typeof m.expedited !== 'boolean') return 'bad arguments';
        const r = this.command(role, m, { position, target: eff, holdOverride: m.holdOverride, expedited: m.expedited === true });
        if (m.name === 'SET_GPS' && role !== 'instructor') return 'instructor only';
        return r?.stage === 'refused' ? `${r.name} refused: ${r.reason}` : null; }
      case 'resend': {
        const r = this.resend(role, m.commandId, position, eff, m.holdOverride);
        if (!r?.refused) return null;
        // the reason names the command, and the operator must not learn about the instructor's
        return r.record.channel === 'instructor' && role !== 'instructor' ? 'instructor only' : `${r.record.name} refused: ${r.refused}`; }
      case 'command_hold': {
        const id = eff ?? this.selected; if (!id) return 'no target selected';
        if (m.action === 'place') return this.commanding[id].placeHold(role, position, m.reason);
        return m.action === 'lift' ? this.commanding[id].liftHold(role, position, m.reason) : 'bad arguments';
      }
      case 'command_queue': return this.handleQueue(role, position, m, eff);
      case 'proc': return this.handleProcedure(role, position, m, eff);
      case 'contact_hold': return eff === 'replay' ? 'replay: commands are disabled, the console shows a recording' : this.handleHold(role, position, m);
      case 'override': case 'clear_override': case 'fault': {
        const r = this.command(role, m, { position, target: eff });
        if (role !== 'instructor') return 'instructor only';
        return r?.stage === 'refused' ? `${r.name} refused: ${r.reason}` : null;
      }
      default:
        if (role !== 'instructor') {
          this.security({ kind: 'authority_refused', level: 'caution', target: null, source: `${role} at ${position}`, text: 'Tried an instructor action without the authority' });
          return 'instructor only';
        }
        return this.handleInstructor(m);
    }
  }

  // ---------- replay of a past session (see replay.ts) ----------
  private replayCacheRoot(): string { return join(this.opts.sessionsDir, '_replay-cache'); }

  replayReset(hello: unknown | null) {
    rmSync(this.replayCacheRoot(), { recursive: true, force: true });
    this.imageCaches.replay = new ImageCache(this.replayCacheRoot(), 'replay');
    this.t.replay = newTarget('replay', this.telemetryFor('replay')); this.commanding.replay = this.commandingFor('replay');
    this.t.replay.link = { send() { /* a recording takes no commands */ }, close() { /* nothing to close */ } };
    this.acks.replay = new AckStore(); this.sysQuiet.replay = null; this.boards.replay = new GoBoard(); this.polledAt.replay = null;
    this.history.clearTarget('replay');
    this.packetStore.clear('replay');
    // the device profile recorded with the session; else the profile of the phone now in force
    this.device.replay = hello ? resolveDevice(this.deviceProfiles, null) : this.device.phone;
    if (hello) this.applyDevice('replay', hello as any);
    this.sysDefs.replay = this.defsFor('replay');
    this.sysMon.replay = new SysMonitor(this.sysDefs.replay);
    if (hello && typeof hello === 'object') this.flightText('replay', JSON.stringify({ ...(hello as object), target: 'replay' }));
  }

  replayFeed(chunks: Uint8Array[], passedOver: ReadonlySet<Uint8Array> = new Set()) {
    this.bulk = []; this.passedOver = passedOver;
    try { for (const c of chunks) this.flightBinary('replay', c); }
    finally {
      const added = this.bulk; this.bulk = null; this.passedOver = new Set();
      if (added.length) for (const fn of this.appendListeners) { try { fn('replay', added); } catch { /* ignore */ } }
    }
  }

  replayActive(active: boolean) {
    // The replay never changes the global selected target: only consoles that opened or chose it see it (replayViewers).
    if (!active) this.replayViewers.clear();
  }

  /** Console messages replay_*; returns an error text or null. The replay is shared, but only the console that opened it (or chose it with select) views it. */
  async handleReplay(role: Role, position: ConsolePosition, m: ClientMessage, key?: object): Promise<string | null> {
    if (position === 'WALL') return 'the wall display is read-only';
    switch (m.type) {
      case 'replay_open': { const e = await this.replay.openSession(String(m.session), m.source); if (!e && key) this.replayViewers.add(key); return e; }
      case 'replay_close': this.replay.close(); return null;
      case 'replay_leave': if (key) this.replayViewers.delete(key); return null;
      case 'replay_play': this.replay.play(); return this.replay.open ? null : 'no replay open';
      case 'replay_pause': this.replay.pause(); return null;
      case 'replay_speed': return this.replay.setSpeed(Number(m.speed));
      case 'replay_seek': this.replay.seek(Number(m.ms)); return null;
      case 'replay_next': return this.replay.next() ? null : 'no later event';
    }
    return null;
  }

  // ---------- snapshots ----------
  private estClockS(s: TargetState): { s: number | null; estimated: boolean } {
    if (!s.clockAnchor) return { s: null, estimated: true };
    const fresh = !s.tm.stale();
    if (!s.scheduleSent) {
      // No schedule was sent to this target. The craft's own mission clock only runs from the schedule, so it reports 0 in every
      // housekeeping packet; extrapolating that at the demo schedule's rate gave a 0..11 s sawtooth. Show a retained value as is.
      return s.clockAnchor.missionS > 0 ? { s: Math.round(s.clockAnchor.missionS + (this.now() - s.clockAnchor.realMs) / 1000), estimated: !fresh } : { s: null, estimated: !fresh };
    }
    const rate = (s.scheduleSent?.schedule ?? this.schedule).rate;
    return { s: Math.max(0, Math.round(s.clockAnchor.missionS + ((this.now() - s.clockAnchor.realMs) / 1000) * rate)), estimated: !fresh };
  }

  private channelViews(s: TargetState, frameStale: boolean, frameAgeMs: number): ChannelFull[] {
    const hk = s.tm.last('housekeeping');
    return (dict.channels as any[]).map((ch, i) => {
      const c = hk?.channels[i];
      const value = c && c.quality !== 2 ? c.effective : null;
      const ov = s.overrides.get(i);
      const stale = !c || frameStale || c.quality === 1;
      return {
        id: ch.id, unit: ch.unit, group: ch.group, part: ch.part, value, band: 'none' as Band, quality: c ? name('quality', c.quality) : 'UNAVAILABLE',
        stale, ageMs: c ? (frameStale ? frameAgeMs : 0) + c.sampleAgeMs : 0,
        physical: c?.physical ?? null, simulated: c?.simulated ?? null, effective: c?.effective ?? null,
        source: c ? name('source', c.source) : 'NONE', policy: c ? name('policy', c.policy) : 'NONE',
        override: ov && ov.expiresAtMs > this.now() ? ov : null,
      };
    });
  }

  /** Contact state the schedule predicts at mission time [t]: the initial state, then AOS and LOS events up to [t]. */
  private scheduledContact(sched: { initial: { contact: boolean }; events: { tS: number; kind: string }[] }, t: number): boolean {
    let c = sched.initial.contact;
    for (const e of sched.events) { if (e.tS > t) break; if (e.kind === 'AOS') c = true; else if (e.kind === 'LOS') c = false; }
    return c;
  }

  private powerSaveOf(s: TargetState, clock: { s: number | null }, sched: Schedule): View['powerSave'] {
    const hk = s.tm.last('housekeeping'); const active = hk?.mode === 2;
    const now = this.now();
    const radio = {
      hold: { armedS: s.hold.armedS, untilMs: s.hold.untilMs !== null && s.hold.untilMs > now ? s.hold.untilMs : null, procedure: s.hold.procedure },
      radioOffUntilMs: s.radioOffUntilMs !== null && s.radioOffUntilMs > now ? s.radioOffUntilMs : null,
      radioControl: (this.device[s.id].profile.hardware.radioControl === 'app' ? 'app' : 'none') as 'app' | 'none',
    };
    const none = { active, asleep: false, nextContactInS: null, ...radio };
    if (!active || !s.scheduleSent || clock.s === null || hk.linkMode !== 1) return none;
    // A held craft stays linked past LOS; a released one sleeps while the schedule still shows contact.
    if (radio.hold.untilMs !== null && this.craftAwake(s)) return none;
    if (this.scheduledContact(sched, clock.s) && !s.sleeping) return none;
    const aos = sched.events.find((e) => e.tS > clock.s! && e.kind === 'AOS');
    const rate = sched.rate > 0 ? sched.rate : 1;
    return { ...radio, active, asleep: true, nextContactInS: aos ? Math.max(0, Math.round((aos.tS - clock.s) / rate)) : null };
  }

  private gpsView(s: TargetState, sched: Schedule, now: number): GpsView {
    const g = s.tm.last('gps');
    const ageMs = s.tm.ageMs('gps', now);
    const fresh = g !== null && ageMs !== null && ageMs <= 3 * 5000 + this.staleAfterMs(s.id);
    const num = (v: number | null) => v;
    const track: [number, number][] = [];
    const tr = sched.track;
    if (tr) for (let i = 0; i < tr.samples.length; i += Math.max(1, Math.round(30 / tr.stepS))) track.push([tr.samples[i][0], tr.samples[i][1]]);
    const hasSim = g !== null && g.simLatDeg !== null && g.simLonDeg !== null;
    const hasReal = g !== null && g.realLatDeg !== null && g.realLonDeg !== null;
    const hasNet = g !== null && g.netLatDeg != null && g.netLonDeg != null;
    return {
      fresh, ageMs,
      network: {
        state: g?.netState ?? null, stateText: g?.netState === undefined ? '-' : name('netPosState', g.netState),
        accM: g?.netAccM ?? null, ageS: g?.netAgeS ?? null,
        position: hasNet ? { latDeg: g!.netLatDeg!, lonDeg: g!.netLonDeg!, altM: g!.netAltM ?? NaN } : null,
      },
      sim: hasSim ? { latDeg: g!.simLatDeg!, lonDeg: g!.simLonDeg!, altKm: g!.simAltKm ?? NaN, speedKmS: g!.simSpeedKmS ?? NaN } : null,
      directions: directionsOf(s),
      receiverState: g?.receiverState ?? 0, receiverText: g ? name('gpsState', g.receiverState) : '-',
      receiverEnabled: g?.receiverEnabled ?? true, receiverSimulated: g?.receiverSimulated ?? false, realSent: g?.realSent ?? false,
      satsInView: g ? g.satsInView : null, satsUsed: g ? g.satsUsed : null,
      meanCn0DbHz: num(g?.meanCn0DbHz ?? null), hAccM: num(g?.hAccM ?? null), fixAgeS: num(g?.fixAgeS ?? null),
      real: hasReal ? { latDeg: g!.realLatDeg!, lonDeg: g!.realLonDeg!, altM: g!.realAltM ?? NaN } : null,
      track, trackStepS: tr ? Math.max(tr.stepS, 30) : 30,
    };
  }

  /** Text rows for the Systems tab. Coordinates are never in these rows. */
  private gpsRows(v: GpsView): { label: string; value: string }[] {
    const f = (x: number | null, d: number, u: string) => (x === null || Number.isNaN(x) ? 'n/a' : `${x.toFixed(d)} ${u}`);
    return [
      { label: 'Receiver', value: v.receiverText },
      { label: 'Receiver switch', value: v.receiverEnabled ? 'ON' : 'OFF' },
      { label: 'Real coordinates', value: v.realSent ? (v.real ? 'SENT' : 'SENT (no fix)') : 'NOT SENT' },
      { label: 'Satellites used / in view', value: v.satsInView === null ? '-' : `${v.satsUsed} / ${v.satsInView}` },
      { label: 'Mean C/N0', value: f(v.meanCn0DbHz, 1, 'dB-Hz') },
      { label: 'Horizontal accuracy', value: f(v.hAccM, 1, 'm') },
      { label: 'Wi-Fi position', value: v.network.stateText },
      { label: 'Simulated altitude', value: f(v.sim?.altKm ?? null, 1, 'km') },
      { label: 'Simulated speed', value: f(v.sim?.speedKmS ?? null, 2, 'km/s') },
    ];
  }

  /** Evaluate every numeric Systems row, log limit crossings and stale/recovered, and build View.sys. */
  private sysView(s: TargetState, channels: ChannelView[], frameStale: boolean, frameAgeMs: number | null, powerSave: View['powerSave'], clockS: number | null, sched: Schedule, now: number, instructor: boolean): View['sys'] {
    const id = s.id;
    const silent = powerSave.asleep || (this.linkModeOf(s) === 'MISSION' && clockS !== null && !!s.scheduleSent && !this.scheduledContact(sched, clockS));
    const samples: Record<string, RowSample> = {};
    for (const d of this.sysDefs[id]) {
      const src = d.src;
      if (src.kind === 'channel') { const c = channels.find((x) => x.id === src.id); samples[d.mnemonic] = c ? { value: c.value, stale: c.stale } : { value: null, stale: false }; }
      else if (src.kind === 'frameAgeS') samples[d.mnemonic] = { value: frameAgeMs === null ? null : frameAgeMs / 1000, stale: silent };
      else {
        const ls = src.ids.map((i) => s.tm.value(i));
        if (ls.some((l) => !l)) samples[d.mnemonic] = { value: null, stale: false };
        else {
          const vals = ls.map((l) => l!.v);
          samples[d.mnemonic] = { value: src.norm ? Math.hypot(...vals) : vals[0], stale: frameStale || ls.some((l) => now - l!.at > d.staleAfterMs) };
        }
      }
    }
    // the whole link going quiet is one event, not one per row; a closed link that was expected (sleep, loss of signal) is not an alarm
    const seen = s.tm.last('housekeeping') !== null; const quiet = frameStale && seen;
    if (seen) {
      const was = this.sysQuiet[id];
      if (was !== null && quiet !== was) {
        if (quiet && !silent) this.event('sys_event', id, { kind: 'STALE', level: 'stale', text: 'Telemetry frozen: no frame arriving' });
        if (!quiet) this.event('sys_event', id, { kind: 'STALE', level: 'clear', text: 'Telemetry resumed' });
      }
      this.sysQuiet[id] = quiet;
    }
    for (const e of this.sysMon[id].update(now, samples, frameStale, silent)) this.event('sys_event', id, { kind: e.kind, level: e.level, tag: e.tag, text: e.text });
    const events = instructor ? this.events : this.events.filter((e) => !aboutInstructor(e));
    const log = buildEventLog(events, id, (cid) => {
      const r = this.commanding[id].record(cid);
      return r ? (r.auto || r.opcode === OPCODE.SET_FAULT || (!instructor && r.channel === 'instructor') ? null : r.name) : undefined;
    }, undefined, (name) => INSTRUCTOR_NAMES.has(name), (cid) => this.commanding[id].record(cid)?.sentBy);
    const v = this.sysMon[id].view(now, log);
    return { ...v, master: this.acks[id].apply(v.master.items) };
  }

  private deviceView(id: TargetId): DeviceView {
    const d = this.device[id];
    return { id: d.profile.id, displayName: d.profile.displayName, reported: d.reported, exact: d.exact, hardware: d.profile.hardware };
  }

  private buildView(id: TargetId, viewer: { role: Role; position: ConsolePosition } = { role: 'operator', position: 'WALL' }): View {
    const s = this.t[id];
    const now = this.now();
    const hk = s.tm.last('housekeeping');
    const frameAgeMs = s.tm.frameAgeMs(now);
    const hkAge = s.tm.ageMs('housekeeping', now) ?? 0;
    const frameStale = s.tm.stale(now);
    const full = this.channelViews(s, frameStale, hkAge);
    const channels: ChannelView[] = full.map(({ id: cid, unit, group, part, value, band, quality, stale, ageMs }) => ({ id: cid, unit, group, part, value, band, quality, stale, ageMs }));
    const contact = s.tm.contact();
    const clock = this.estClockS(s);
    const sched = s.scheduleSent?.schedule ?? this.schedule;
    let nextEvent: View['nextEvent'] = null;
    if (clock.s !== null && s.scheduleSent) {
      const ne = sched.events.find((e) => e.tS > clock.s! && e.kind !== 'CAPTURE');
      if (ne) nextEvent = { kind: ne.kind, tS: ne.tS, inS: ne.tS - clock.s };
    }
    const powerSave = this.powerSaveOf(s, clock, sched);
    const gps = this.gpsView(s, sched, now);
    const att = s.tm.last('attitude'); const craftStatus = s.tm.last('craftStatus');
    const autonomy = autonomyOf(craftStatus?.control, craftStatus?.pointing); const thermal = thermalOf(craftStatus?.thermal); const sources = sensorSources(s.tm.last('sensors')?.fieldSources);
    const statusAge = s.tm.age('craftStatus', now);
    const attAge = s.tm.ageMs('attitude', now) ?? 0;
    const attStale = !att || attAge > this.staleAfterMs(s.id) || att.quality !== 0;
    const pv = (cid: string) => {
      const c = channels.find((x) => x.id === cid)!;
      return c.value === null ? 'n/a' : `${c.value.toFixed(2)} ${c.unit}${c.stale ? ' STALE' : ''}`;
    };
    const sub: View['subsystems'] = {
      OBC: [
        { label: 'Mode', value: hk ? name('mode', hk.mode) : '-' },
        { label: 'Mission elapsed', value: clock.s === null ? '-' : `${clock.s} s${clock.estimated ? ' (est.)' : ''}` },
        { label: 'Recorder depth', value: hk ? `${hk.recorderDepth} frames` : '-' },
        { label: 'Boot count', value: hk ? String(hk.bootCount) : '-' },
      ],
      ADCS: [
        { label: 'Quaternion x y z w', value: att ? att.q.map((v) => v.toFixed(3)).join(' ') : '-' },
        { label: 'Attitude quality', value: att ? (attStale ? 'STALE' : 'GOOD') : '-' },
      ],
      COM: [
        { label: 'Contact', value: contact.text },
        { label: 'Link mode', value: hk ? name('linkMode', hk.linkMode) : '-' },
        { label: 'Last packet', value: frameAgeMs === null ? 'none' : `${(frameAgeMs / 1000).toFixed(1)} s ago` },
      ],
      PAYLOAD: [
        { label: 'Capture', value: hk ? name('captureState', hk.captureState) : '-' },
        { label: 'Images stored', value: hk ? String(hk.imageCount) : '-' },
        { label: 'Last image id', value: hk ? (hk.lastImageId ? String(hk.lastImageId) : 'none') : '-' },
      ],
      GPS: this.gpsRows(gps),
      EPS: channels.filter((c) => c.group === 'EPS').map((c) => ({ label: c.id, value: pv(c.id) })),
    };
    const toMap = (l: { label: string; value: string }[]) => Object.fromEntries(l.map((x) => [x.label, x.value]));
    const parts: View['parts'] = {
      structure: { Mode: sub.OBC[0].value, Attitude: sub.ADCS[0].value },
      phone: toMap(sub.OBC), payload: toMap(sub.PAYLOAD), eps: toMap(sub.EPS), adcs: toMap(sub.ADCS), com: toMap(sub.COM),
    };
    const sys = this.sysView(s, channels, frameStale, frameAgeMs, powerSave, clock.s, sched, now, viewer.role === 'instructor');
    // One judge: a channel's band is the limits engine's state for the row that shows it. No engine row, no band.
    for (const d of this.sysDefs[id]) {
      if (d.src.kind !== 'channel') continue;
      const c = channels.find((x) => x.id === (d.src as { id: string }).id); const r = sys.rows[d.mnemonic];
      if (c && r) c.band = r.state === 'warning' ? 'red' : r.state === 'caution' ? 'yellow' : 'none';
    }
    const history: HistoryPoint[] = s.tm.trend.map((h) => ({ t: h.t, v: h.effective, playback: h.playback }));
    // The message that ends a transfer can be lost like any other: silence ends it too.
    const silenceMs = IMAGE_SILENCE_MS + (s.radio?.pictureDelayMs(0) ?? 0);
    for (const a of s.assemblies.values()) if (a.status === 'receiving' && this.now() - Math.max(a.lastChunkAt, a.askedAt ?? 0) > silenceMs) { a.status = 'incomplete'; a.detail = `${a.chunks.size}/${a.chunkCount} chunks`; }
    const chunked: ImageInfo[] = [...s.assemblies].map(([imageId, a]) => ({
      imageId, status: a.status, chunksHave: a.chunks.size, chunksTotal: a.chunkCount, length: a.totalLength, crc32Hex: hex32(a.crc),
      computedCrc32Hex: a.computed === null ? null : hex32(a.computed), capturedUtcMs: s.imageList.get(imageId)?.capturedUtcMs ?? null,
      url: a.status === 'ok' ? `/api/image/${id}/${imageId}/${hex32(a.crc)}` : null, detail: a.detail,
    }));
    const files = id === 'sim' || id === 'phone' ? this.files.of(id) : null;
    const byFile = files?.images((imageId) => s.imageList.get(imageId)?.capturedUtcMs ?? null) ?? [];
    const images = [...chunked.filter((c) => !byFile.some((f) => f.imageId === c.imageId)), ...byFile].sort((a, b) => a.imageId - b.imageId);
    const pb = s.tm.recorded;
    const refuseReason = this.commanding[s.id].refusal(OPCODE.PING, 'operator');
    const functions = s.radio?.resources(), dishPlan = this.dishPlan(), equipment = equipmentOf(craftStatus?.equipment), relays = s.radio?.relayViews(equipment?.downlinkRate);
    return {
      target: id, sourceLabel: id === 'bench' ? 'SIM RX' : id === 'hackrf' ? 'HACKRF' : id === 'sim' ? 'SIM' : id === 'replay' ? 'REPLAY' : 'PHONE', connected: this.connected(s), build: s.hello?.build ?? null,
      mode: hk ? name('mode', hk.mode) : null, linkMode: hk ? name('linkMode', hk.linkMode) : null,
      contact: contact.text, contactFresh: contact.fresh, sun: hk ? name('sun', hk.sun) : 'UNKNOWN',
      clockS: clock.s, clockEstimated: clock.estimated, metKind: clock.s === null ? 'none' : 'schedule', serverNowMs: now, nextEvent, powerSave, gps,
      schedule: s.scheduleSent ? { validForS: sched.validForS, rate: sched.rate, initial: { contact: !!sched.initial.contact, sun: sched.initial.sun }, events: sched.events.map((e) => ({ tS: e.tS, kind: e.kind })) } : null,
      frameAgeMs, stale: frameStale, channels, subsystems: sub, parts,
      sensorSources: sources, autonomy, equipment, thermal,
      readingAges: { sensorSources: sources && s.tm.age('sensors', now), autonomy: autonomy && statusAge, thermal: thermal && statusAge },
      radio: s.radio?.view() ?? null, receiveChain: s.radio?.receiveChain() ?? null, ...(s.radio && (this.opts.furtherSites?.length || dishPlan) ? { sites: s.radio.siteViews() } : {}), ...(relays?.length ? { relays } : {}), ...(s.radio && dishPlan ? { dishPlan } : {}), ...(s.radio ? { stationEquipment: s.radio.equipment(), ...(functions ? { resources: functions } : {}) } : {}), ...(s.radio || s.radioSaved ? { contacts: this.contactsOf(s, CONTACTS_SHOWN) } : {}),
      attitude: att ? { q: att.q, stale: attStale, ageMs: attAge + att.sampleAgeMs } : null,
      commands: this.commanding[id].records.filter((c) => c.channel === 'operator').slice(-60).reverse(),
      timeline: buildTimeline(this.commanding[id].records.filter((c) => (viewer.role === 'instructor' ? c.opcode !== OPCODE.SET_FAULT : c.channel !== 'instructor')), now),
      commandHold: this.holdView(id),
      ...(id === 'sim' || id === 'phone' ? { commandQueue: this.queues[id].view(), commandPlans: this.plans[id].view() } : {}),
      commandAudit: operatorAudit(this.commanding[id].attempts),
      images, transfers: files?.transfers() ?? [], imageCatalog: this.imageCaches[id].catalog(), imageListedAtMs: this.imageCaches[id].listedAtMs(), imageListStatus: this.listStatus(s), linkGaps: s.gaps.slice(-10),
      playback: {
        count: pb.length, firstUtcMs: pb[0]?.utcMs ?? null, lastUtcMs: pb[pb.length - 1]?.utcMs ?? null, receivedAtMs: s.tm.recordedAtMs, freshAfter: s.tm.freshAfterRecorded,
        frames: pb.slice(-30).map((f) => ({ utcMs: f.utcMs, mode: name('mode', f.mode), soc: f.channels[0].effective, contact: name('contact', f.contact), sun: name('sun', f.sun) })),
        sunCounts: pb.reduce<Record<string, number>>((m, f) => { const k = name('sun', f.sun); m[k] = (m[k] ?? 0) + 1; return m; }, {}),
      },
      history: history.slice(-400), sys, device: this.deviceView(id), canCommand: refuseReason === null, refuseReason,
      board: this.boards[id].view((p) => this.positionConnected(p)), polledAtMs: this.polledAt[id], procedures: this.proc.view(id, viewer),
    };
  }

  /** The margins the ground expects over the current or next pass of a simulated craft. Null without a modeled radio link. */
  linkPrediction(target: TargetId): LinkPrediction | null {
    return this.t[target]?.radio?.prediction() ?? null;
  }

  /** The predicted margins beside the measured ones. The run file keeps the measured ones over a restart. */
  linkMargin(target: TargetId): LinkMargin {
    const prediction = this.linkPrediction(target), radio = this.t[target]?.radio;
    const base = { prediction, nowMs: radio?.missionTimeMs ?? null, serverMs: this.now() };
    if (!prediction || !radio || (target !== 'sim' && target !== 'phone')) return { ...base, rateDb: 0, measured: [] };
    return { ...base, rateDb: this.rateDb(target, prediction), measured: this.marginLog(target, radio.selectedSite).of(prediction.pass) };
  }

  snapshot(role: Role, port: number, position: ConsolePosition = 'FLIGHT', key?: object): Snapshot {
    const viewing = !!key && this.replayViewers.has(key) && this.replay.open;
    const sel: TargetId | null = viewing ? 'replay' : this.selected;
    const tok = this.tokens.current();
    const snap: Snapshot = {
      type: 'state', role, position, positions: POSITIONS, nowMs: this.now(),
      mission: { id: this.missionId, station: this.scheduleMeta.station ?? DEFAULT_STATION, ootk: this.opts.ootkVersion, protocol: dictionary.protocol },
      pairing: { token: tok.token, expiresAtMs: tok.expiresAtMs, hosts: this.opts.hosts, port, devToken: !!this.opts.devToken },
      selected: sel, replayViewing: viewing,
      // With the replay, never connected: a page needs the name and the parts of the recorded craft.
      targets: Object.fromEntries([...TARGETS, 'replay' as const].map((id) => [id, {
        connected: id !== 'replay' && this.connected(this.t[id]), build: this.t[id].hello?.build ?? null, craft: craftFromHello(this.t[id].hello),
        frameAgeMs: this.t[id].tm.frameAgeMs(),
      }])) as Snapshot['targets'],
      view: sel ? this.buildView(sel, { role, position }) : null,
      interfaces: this.interfacesView(),
      ...(this.opts.station && !viewing ? { station: { ...this.opts.station.view(), canOpen: this.stationControl(role, position, viewing) } } : {}),
      replay: this.replay.current(),
      findings: this.findings.view(),
    };
    if (!viewing) { const links = this.linksView(role, position); if (Object.keys(links).length) snap.links = links; if (this.linkStore.plainTargets.length) snap.plainLinks = this.linkStore.plainTargets; }
    if (seesSecurity(role, position)) { snap.security = this.securityLog.view(); snap.incidents = this.incidents.view(); if (this.network) snap.network = this.network.view(); }
    if (role === 'instructor') {
      const id = sel;
      const s = id ? this.t[id] : null;
      snap.instructor = {
        channels: s ? this.channelViews(s, s.tm.stale(), s.tm.ageMs('housekeeping') ?? 0).map((c) => ({ ...c, band: snap.view?.channels.find((x) => x.id === c.id)?.band ?? 'none' })) : [],
        history: s ? s.tm.trend.slice(-600) : [],
        commands: s ? this.commanding[s.id].records.slice(-60).reverse() : [],
        packets: this.packets.filter((p) => !id || p.target === id).slice(-120).reverse(),
        events: this.events.slice(-80).reverse(),
        faults: s ? [...s.faults].sort((a, b) => a - b) : [],
        link: s?.radio?.truthView() ?? null, ...(s?.radio ? { stationTruth: s.radio.stationTruth() } : {}),
        schedule: {
          current: this.schedule, currentMeta: this.scheduleMeta, currentSource: this.scheduleSource,
          pending: this.pending?.schedule ?? null, pendingMeta: this.pending?.meta ?? null, linkModeConfigured: this.linkModeConfigured,
        },
        lastExport: this.lastExport, capabilities: s?.hello?.capabilities ?? null,
        scheduleAck: s?.scheduleSent ? { sentAtMs: s.scheduleSent.sentAtMs, ackAtMs: s.scheduleSent.ackAtMs, missionId: s.scheduleSent.missionId } : null,
      };
    }
    return snap;
  }

  private interfacesView() {
    return this.ifaces.view([...this.consolePos].map(([k, position]) => ({ role: this.consoleRole.get(k) ?? 'operator', position })));
  }
  /** Instructor: drop the craft's websocket (it reconnects by itself) or zero the interface counters. */
  private interfaceAction(role: Role, m: { type: 'iface_disconnect' | 'iface_reset'; target: TargetId }): string | null {
    if (role !== 'instructor') return 'instructor only';
    if (m.target !== 'sim' && m.target !== 'phone') return 'unknown target';
    if (m.type === 'iface_reset') { this.ifaces.reset(m.target); this.event('iface_reset', m.target); return null; }
    const s = this.t[m.target];
    if (!s.link) return 'target not connected';
    this.ifaces.noteReason(m.target, 'disconnected by instructor');
    this.event('iface_disconnect', m.target, { by: 'instructor' });
    s.link.close(4010, 'disconnected by instructor');
    return null;
  }
  // ---------- procedures ----------
  private makeProcedureRunner(): ProcedureRunner {
    const names = new Set(sysRowDefs().map((d) => d.mnemonic));
    const r = new ProcedureRunner({
      now: () => this.now(),
      sendCommand: (role, position, target, msg, procedure) => this.command(role, msg, { position, target: target as TargetId, procedure }),
      commandRecord: (target, id) => { const c = this.commanding[target as TargetId].find(id); return c ? { stage: c.stage, reason: c.reason, text: commandText(c), payloadText: c.payloadText, progressAtMs: this.pictureProgressAt(this.t[target as TargetId], c) } : null; },
      telemetry: (target) => this.procTelemetry(target as TargetId),
      event: (kind, target, detail) => this.event(kind, target as TargetId, detail),
      reportDir: join(this.missionDir, 'procedures'),
    }, PROCEDURES, { mnemonics: names, fields: FIELD_NAMES, enums: PROCEDURE_ENUMS });
    r.startTimer();
    return r;
  }
  /** What a procedure step can read: the fields of the view (null while telemetry is stale) and every Systems row with its limit state. */
  private procTelemetry(id: TargetId): Telemetry {
    const v = this.buildView(id); const hk = this.t[id].tm.last('housekeeping'); const live = !v.stale && !!hk;
    const fields: Telemetry['fields'] = {
      connected: v.connected, stale: v.stale, canCommand: v.canCommand,
      mode: live ? v.mode : null, linkMode: live ? v.linkMode : null, contact: v.contact, sun: live ? v.sun : null,
      captureState: live ? name('captureState', hk!.captureState) : null, imageCount: live ? hk!.imageCount : null, lastImageId: live ? hk!.lastImageId : null, recorderDepth: live ? hk!.recorderDepth : null,
      ...this.groundFields(id, v),
    };
    const limits: Telemetry['limits'] = {};
    for (const [m, r] of Object.entries(v.sys.rows)) { fields[m] = r.stale ? null : r.v; limits[m] = r.stale ? null : r.state; }
    return { fields, limits };
  }
  /** The procedure fields that the ground works out itself (GROUND_ENUMS and the rest, see procedures/define.ts). */
  private groundFields(id: TargetId, v: View): Telemetry['fields'] {
    const s = this.t[id];
    const fresh = v.readingAges?.autonomy?.stale === false && !v.stale;
    const running = v.transfers.some((t) => t.state === 'requested' || t.state === 'receiving') || v.images.some((i) => i.status === 'receiving');
    const have = new Set([...v.images.filter((i) => i.status === 'ok').map((i) => i.imageId), ...v.imageCatalog.filter((i) => i.retrieved).map((i) => i.imageId)]);
    const stopped = [...v.images.filter((i) => i.status === 'incomplete' || i.status === 'bad').map((i) => i.imageId),
      ...v.transfers.flatMap((t) => (t.imageId !== null && (t.state === 'failed' || t.state === 'canceled' || t.state === 'bad') ? [t.imageId] : []))];
    const missing = [...new Set(stopped)].filter((i) => !have.has(i));
    const pictures = v.imageListedAtMs !== null || v.images.length > 0 || v.transfers.length > 0;
    const sec = s.space && s.framed && v.connected && !v.stale ? s.space.security : null;
    const report = sec?.currentReport(SECURITY_REPORT_MS) ?? null;
    return {
      heater: fresh ? v.equipment?.heater ?? null : null,
      cameraCover: fresh ? v.equipment?.cameraCover ?? null : null,
      attitudeControl: fresh ? v.autonomy?.control ?? null : null,
      signalLocked: v.connected && (!v.radio || v.radio.state === 'cable' || v.radio.state === 'locked'),
      commandLinkReady: v.connected && this.linkRefusal(id, OPCODE.PING, {}) === null,
      commandHold: this.commanding[id].hold !== null,
      scheduleKnown: v.metKind === 'schedule',
      queuedCommands: id === 'sim' || id === 'phone' ? this.queues[id].view().entries.length : 0,
      transferRunning: running,
      incompletePictures: pictures ? missing.length : null,
      incompleteImageId: missing.length ? Math.max(...missing) : null,
      securityProblem: sec ? !!sec.view().problem : null,
      securityAlarm: report ? report.alarm : null,
      // Association 0: the craft has taken no command frame since it started, so there is no last frame to judge.
      securityBadMac: report?.lastSpi ? report.badMac : null,
      securityBadSequence: report?.lastSpi ? report.badSequence : null,
      securityAssociationOk: sec ? sec.associationsOk : null,
      unknownSenders: report ? this.openUnknownSenders(id) : null,
    };
  }
  /** Rows of the security log about frames of somebody else. A closed incident settles the rows in it, until such a row counts once more. */
  private openUnknownSenders(id: TargetId): number {
    const settled = this.incidents.view().filter((i) => i.closed).flatMap((i) => i.events);
    return this.securityLog.view(Infinity).filter((e) => e.kind === 'unknown_sender' && e.target === id
      && !settled.some((x) => x.id === e.id && x.lastAtMs >= e.lastAtMs)).length;
  }
  private handleProcedure(role: Role, position: ConsolePosition, m: Extract<ClientMessage, { type: 'proc' }>, eff?: TargetId): string | null {
    const id = eff ?? this.selected; if (!id) return 'no target selected';
    const actor = { role, position };
    if (m.action === 'start') return this.proc.start(id, m.procedureId ?? '', actor, { singleStep: m.singleStep });
    return this.proc.control(id, m.action, actor, m.text, m.runId);
  }
  /**
   * GET /api/procedures and /api/procedure-report/<runId>.<json|md>: the catalogue and the stored reports of this session. Reports with values of the
   * link security are for those who see it.
   */
  procedureApi(path: string, role: Role, position: ConsolePosition): { type: string; body: string | { file: string } } | { refused: string } | null {
    const security = seesSecurity(role, position);
    const file = (dir: string, runId: string, ext: string) => {
      const f = reportPath(dir, runId, ext);
      if (!f) return null;
      if (!security && storedReportHasSecurity(dir, runId)) return { refused: 'this position does not see the link security, which this report has' };
      return { type: ext === 'json' ? 'application/json' : 'text/plain; charset=utf-8', body: { file: f } };
    };
    if (path === '/api/procedures') return { type: 'application/json', body: JSON.stringify(this.proc.catalog()) };
    // reports of any stored session (the Data tab): list and files
    const sl = /^\/api\/session-procedure-reports\/(m-[\w-]+)$/.exec(path);
    if (sl && SESSION_ID.test(sl[1])) return { type: 'application/json', body: JSON.stringify(listReportSummaries(join(this.sessionsDir, sl[1], 'procedures'), security)) };
    const sf = /^\/api\/session-procedure-report\/(m-[\w-]+)\/([a-z0-9-]+)\.(json|md)$/.exec(path);
    if (sf && SESSION_ID.test(sf[1])) return file(join(this.sessionsDir, sf[1], 'procedures'), sf[2], sf[3]);
    const m = /^\/api\/procedure-report\/([a-z0-9-]+)\.(json|md)$/.exec(path);
    return m && file(join(this.missionDir, 'procedures'), m[1], m[2]);
  }

  takeNotices(): string[] { const n = this.notices; this.notices = []; return n; }

  /** A verified cached picture. With crcHex the exact id+CRC-32 entry, without it the newest copy of the id. */
  imageFile(id: TargetId, imageId: number, crcHex?: string): string | null {
    const cache = this.imageCaches[id];
    if (!cache) return null;
    if (crcHex !== undefined) return /^[0-9a-f]{8}$/.test(crcHex) ? cache.filePath(imageId, parseInt(crcHex, 16)) : null;
    const l = cache.latestFor(imageId);
    return l ? cache.filePath(imageId, l.crc32) : null;
  }
  getSelected() { return this.selected; }
}

/** The spacecraft a hello names, or null for KLSAT-1, which sends none. */
export function craftFromHello(hello: any): CraftIdentity | null {
  const c = hello?.craft;
  const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 64;
  if (!text(c?.id) || !text(c?.name)) return null;
  return { id: c.id, name: c.name, attitudeReference: c.attitudeReference === 'inertial' ? 'inertial' : 'bench' };
}

/** Mission time at a packet's stamp; null between sending a schedule and the first housekeeping that follows it. */
function missionMs(s: TargetState, packetUtcMs: number): number | null {
  const sent = s.scheduleSent;
  if (sent && (sent.ackAtMs === null || (s.tm.receivedAt('housekeeping') ?? 0) < sent.ackAtMs)) return null;
  return missionTimeMs(packetUtcMs, s.tm.last('housekeeping'), sent?.schedule ?? null);
}

/**
 * Mission time of a picture taken at [capturedUtcMs] on the craft's clock. Null without a schedule, while the craft runs none
 * (it reports 0 then), and for a picture from before the clock was set: that one belongs to a timeline that is over.
 */
function captureMissionMs(s: TargetState, capturedUtcMs: number): number | null {
  const sent = s.scheduleSent;
  if (!sent || !s.tm.last('housekeeping')?.missionElapsedS) return null;
  const at = missionMs(s, capturedUtcMs);
  return at === null || at < (sent.runningSinceUtcMs ?? sent.schedule.startUtcMs) ? null : Math.round(at);
}

/** Keep the two latest reported positions, at mission time. */
function notePosition(s: TargetState, g: Gps) {
  const utcMs = missionMs(s, g.utcMs);
  if (utcMs === null || g.simLatDeg === null || g.simLonDeg === null || g.simAltKm === null) { s.positions = []; return; }
  s.positions = [{ utcMs, latDeg: g.simLatDeg, lonDeg: g.simLonDeg, altKm: g.simAltKm }, ...s.positions.slice(0, 1)];
}

/** Directions at the time of the latest attitude. An attitude relative to the bench has none. */
function directionsOf(s: TargetState): GpsView['directions'] {
  const [last, before] = s.positions;
  if (!last || craftFromHello(s.hello)?.attitudeReference !== 'inertial') return null;
  const att = s.tm.last('attitude'); const at = att ? missionMs(s, att.utcMs) : last.utcMs;
  return at === null ? null : orbitDirections(last, before ?? null, at);
}

function summarize(p: Packet): string {
  switch (p.kind) {
    case 'housekeeping': return `HK ${p.playback ? 'PLAYBACK ' : ''}mode=${name('mode', p.mode)} contact=${name('contact', p.contact)} sun=${name('sun', p.sun)} met=${p.missionElapsedS}`;
    // No coordinates in the summary: it goes to the console packet list.
    case 'gps': return `GPS ${p.playback ? 'PLAYBACK ' : ''}receiver=${p.receiverState} real=${p.realSent ? 'sent' : 'off'}`;
    case 'sensors': return `SENS ${p.playback ? 'PLAYBACK ' : ''}source=${p.source}`;
    case 'craftStatus': return `CRAFT ${p.playback ? 'PLAYBACK ' : ''}source=${p.source}`;
    case 'attitude': return `ATT q=${p.q.map((v) => v.toFixed(2)).join(',')}`;
    case 'imageChunk': return `IMG #${p.imageId} chunk ${p.chunkIndex + 1}/${p.chunkCount}`;
    case 'verification': return `VER cmd=${p.commandId} ${name('stage', p.stage)}${p.reason ? ' ' + name('reason', p.reason) : ''}`;
    default: return `CMD id=${p.commandId} ${OPCODE_NAMES[p.opcode] ?? p.opcode}`;
  }
}
