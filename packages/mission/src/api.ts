/** Types shared between the server and the console (browser). JSON only. */
import type { ContactRecord, ReceiveChainView, StationEquipmentView, StationFault, StationSwitch, StationTruthView, StationView } from '@klgs/station/types';
import type { ResourceView } from '@klgs/station/resources/types';
export type { ResourceStat, ResourceType, ResourceView } from '@klgs/station/resources/types';
export type { ContactRecord, ReceiveChainView, StationEquipmentView, StationFault, StationSwitch, StationTruthView } from '@klgs/station/types';
import type { ProcedureView, RunAction } from './procedures/types';
export type TargetId = 'sim' | 'phone' | 'bench' | 'hackrf' | 'replay';
export type Role = 'operator' | 'instructor';
/** Console position, chosen per console apart from the role. WALL is the read-only projector page. */
export type PositionId = 'FLIGHT' | 'EPS' | 'COMMS' | 'PAYLOAD' | 'CYBER' | 'ANALYSIS';
export type ConsolePosition = PositionId | 'WALL';
/** The team a position belongs to. */
export type TeamId = 'MISSION_CONTROL' | 'GROUND_LINK' | 'PAYLOAD' | 'CYBERSECURITY' | 'ANALYSIS';
export type GoStatus = 'GO' | 'NO-GO' | 'none';
/** One row of the authority table (positions.ts); allow lists command keys (PING, CAPTURE, LIST_IMAGES, GET_IMAGE, SET_GPS, SET_POINTING, NOMINAL, SAFE, POWER_SAVE, and for SET_EQUIPMENT the item: HEATER, GYRO, DOWNLINK_RATE, CAMERA_COVER). */
export interface PositionInfo { id: ConsolePosition; label: string; /** Null for the wall display. */ team: TeamId | null; home: string; allow: 'all' | string[]; reports: boolean }
export interface BoardEntry { position: PositionId; status: GoStatus; atMs: number | null; connected: boolean }
export type Band = 'green' | 'yellow' | 'red' | 'none';

export type ImageListStatus = 'current' | 'refreshing' | 'waiting for contact' | 'commands on hold';

/** A stop on commands to one target, placed by CYBER or the instructor. SAFE and the instructor's simulator commands still go out. */
export interface CommandHold {
  placedAtMs: number; role: Role; position: ConsolePosition; reason: string;
  /** Commands that COP-1 already had. The hold does not stop these. Absent without the space link. */
  withCop1?: number;
}

/** A command that waits in the queue of a target. */
export interface QueuedCommand {
  id: number;
  name: string;
  args: Record<string, number>;
  /** The console that queued it. The command goes out in its name. */
  role: Role;
  position: ConsolePosition;
  queuedAtMs: number;
  /** Dropped unsent from this time on; null when it does not expire. */
  expiresAtMs: number | null;
  /** Only the first entry can have another state than queued. sent: waits for its answer. The last three stopped the queue. */
  state: 'queued' | 'sent' | 'unanswered' | 'rejected' | 'refused';
  /** Its number in the command log once it went out. */
  commandId: number | null;
  sentAtMs: number | null;
  /** Why it stopped the queue. */
  reason: string | null;
}
/** Role and position are null when the queue stopped by itself. */
export interface CommandQueuePause { atMs: number; reason: string; role: Role | null; position: ConsolePosition | null }
export interface CommandQueueView {
  /** In the order they go out. */
  entries: QueuedCommand[];
  /** The most entries it takes. */
  max: number;
  paused: CommandQueuePause | null;
  /** Why the first command does not go out now; null when it can, when the queue is empty and when it is paused. */
  waitingFor: string | null;
}

export type SecurityKind =
  /** A connection with a wrong or expired pairing token, or one that is no spacecraft we know. */
  | 'link_refused'
  /** A spacecraft connected; and one that took over the link of another connection still open. */
  | 'link_opened' | 'link_replaced'
  /** Something other than this computer asked for a console or its data. */
  | 'access_refused'
  | 'authority_refused' | 'hold_placed' | 'hold_lifted' | 'hold_override'
  /** A command went out that the approved plan of the pass does not have. */
  | 'off_plan'
  /** The spacecraft answered a command that is not in this ground's log. */
  | 'unknown_command'
  | 'invalid_packet'
  /** Frame security refused a frame, here or on the spacecraft. */
  | 'frame_rejected'
  /** The spacecraft accepted a command frame with a number that this ground has not used. */
  | 'unknown_sender'
  /** A key or a security association changed, or a try to do that failed. */
  | 'link_security'
  | 'token_replaced';

/** One row of the security log. The same thing again soon after joins the row and raises count. */
export interface SecurityEvent {
  id: number;
  atMs: number;
  lastAtMs: number;
  count: number;
  kind: SecurityKind;
  level: 'info' | 'caution';
  target: TargetId | null;
  /** The console, or the network address, it came from. */
  source: string;
  text: string;
}

/** Limits of the shared security incidents. At a limit the server refuses; it drops nothing. */
export const MAX_INCIDENTS = 30;
export const MAX_INCIDENT_NOTES = 50;
export const MAX_INCIDENT_EVENTS = 50;
/** Longest title, note and finding, in characters, after trimming. */
export const MAX_INCIDENT_TITLE = 80;
export const MAX_INCIDENT_NOTE = 500;
export const MAX_INCIDENT_FINDING = 500;
/** Changes of the owner of one incident, and the longest name of an owner. */
export const MAX_INCIDENT_OWNERS = 50;
export const MAX_INCIDENT_NAME = 40;
/** Who can handle an incident: the seats that see the security log. */
export const INCIDENT_OWNERS = ['CYBER', 'FLIGHT', 'INSTRUCTOR'] as const;
export interface IncidentOwner { position: (typeof INCIDENT_OWNERS)[number]; /** The person at that seat, as typed. */ name: string | null }

export interface IncidentNote { atMs: number; role: Role; position: ConsolePosition; text: string }
/** A shared record of one security matter: what was seen, what the team noted and what it found. */
export interface Incident {
  id: number;
  openedAtMs: number;
  openedBy: { role: Role; position: ConsolePosition };
  title: string;
  /** The target of the linked events when they all have the same one, otherwise null; without events, the target selected at opening. */
  target: TargetId | null;
  /** Copies of the linked security events as they were when linked, because the log is bounded. */
  events: SecurityEvent[];
  notes: IncidentNote[];
  /** Who handles it, oldest first: the last entry counts. Absent while nobody ever did. */
  owners?: { atMs: number; role: Role; position: ConsolePosition; owner: IncidentOwner | null }[];
  /** A closed incident takes no change. */
  closed: { atMs: number; role: Role; position: ConsolePosition; finding: string } | null;
}

/** Limits of the findings of the analysis. At a limit the server refuses; it drops nothing. */
export const MAX_FINDINGS = 50;
export const MAX_FINDING_CHANNELS = 8;
export const MAX_FINDING_TITLE = 80;
export const MAX_FINDING_TEXT = 1000;
export const MAX_FINDING_REASON = 200;
/** What the analysis concluded from the data. The whole team sees it. */
export interface Finding {
  id: number;
  atMs: number;
  role: Role;
  position: ConsolePosition;
  title: string;
  text: string;
  /** The target that its writer looked at, which can be a replay. */
  target: TargetId | null;
  /** The time that the finding is about, on the clock of the data. */
  period: { fromMs: number; toMs: number } | null;
  /** Channels that show it. */
  channels: string[];
  /** FLIGHT read it. */
  acknowledged: { atMs: number; role: Role; position: ConsolePosition } | null;
  /** It does not hold anymore. */
  withdrawn: { atMs: number; role: Role; position: ConsolePosition; reason: string } | null;
}

/** One try to send a command: sent or refused, first send or resend. */
export interface CommandAttempt {
  atMs: number;
  commandId: number;
  name: string;
  args: Record<string, number>;
  channel: Role;
  resend: boolean;
  /** The console that tried, which for a resend can be another one than sent the command first. */
  role: Role;
  position: ConsolePosition;
  /** True when the ground tried by itself. */
  auto?: boolean;
  procedure?: CommandRecord['procedure'];
  outcome: 'sent' | 'refused';
  /** Which rule refused it. */
  rule?: 'authority' | 'arguments' | 'confirmation' | 'hold' | 'plan' | 'target';
  /** Why it was refused; null when it was sent. */
  reason: string | null;
  /** Why FLIGHT or the instructor sent it through a command hold. */
  holdOverride?: string;
  /** How a sent command compares with the approved plan of the pass. Absent when no plan was in force, and for a resend. */
  plan?: AttemptPlan;
}
/** The planned command that a sent one was, or why the plan does not have it. */
export type AttemptPlan = { passId: string; revision: number } & ({ id: number } | { reason: string });

/**
 * What became of the last try of a planned command. sent: no answer yet, so nobody knows. failed: the ground knows that it did not go out.
 * A rejected or failed command does not count as sent and may go out again.
 */
export interface PlanCommandResult { id: number; commandId: number; result: 'sent' | 'accepted' | 'completed' | 'rejected' | 'failed' }

/** The passes of a target and what is planned for them. The plan itself comes from /api/plan: read it again when `changes` moved on. */
export interface CommandPlansView {
  /** Mission time, which passes and plans use. */
  nowMs: number;
  /** During a pass, only commands of its approved plan go out. */
  enforced: boolean;
  /** Every pass with a plan, and the next ones without. */
  passes: {
    id: string; startMs: number; endMs: number;
    plan: {
      changes: number; draftNumber: number;
      /** Number of the revision in force, or null. */
      inForce: number | null;
      /** Ids of the planned commands that went out. Those that the spacecraft rejected or that the ground knows did not go out are not here. */
      sent: number[];
      /** One for each planned command that was tried. */
      results?: PlanCommandResult[];
      /** The spacecraft completed every command of the revision in force that is not cancelled. */
      complete?: boolean;
      /** The prediction of the pass changed since the revision in force was approved. */
      moved: boolean;
    } | null;
  }[];
}

export interface CommandRecord {
  commandId: number;
  name: string;
  opcode: number;
  args: Record<string, number>;
  channel: Role;
  target: TargetId;
  issuedAtMs: number;
  /** sent | accepted | completed | rejected | refused */
  stage: string;
  reason: string | null;
  duplicate: boolean;
  sends: number;
  payloadText: string | null;
  updatedAtMs: number;
  /** True for a command the ground issued by itself (automatic list refresh), not an operator. */
  auto?: boolean;
  /** Role of the console that sent it. */
  sentBy: Role;
  /** Position of the console that sent it. */
  sentAt: ConsolePosition;
  /** Set when a procedure run sent this command: procedure id and 1 based step number. */
  procedure?: { id: string; step: number; runId: string };
  /** Sent past COP-1, on the expedited channel. */
  expedited?: boolean;
  /** What the space link knows about its transport. It says nothing about the execution: `stage` does. */
  link?: { state: 'sent' | 'confirmed' | 'unknown' | 'not-sent'; text: string | null; atMs: number };
  /** Every stage the command reached, with the server time. */
  stages: { stage: string; t: number; reason?: string | null }[];
}

/** One row of the command timeline, built by the server from the command records. */
export interface TimelineRow {
  commandId: number;
  name: string;
  args: Record<string, number>;
  /** Name plus parameters as text, for example "SET_MODE mode=2 engineeringIntervalS=10". */
  text: string;
  sentBy: Role;
  sentAt: ConsolePosition;
  auto: boolean;
  sentAtMs: number;
  /** Procedure id and step number when a procedure run sent it. */
  procedure?: { id: string; step: number };
  chips: { stage: 'SENT' | 'ACCEPTED' | 'COMPLETED' | 'REJECTED' | 'REFUSED' | 'NO RESPONSE'; t: number; reason?: string }[];
  /** Last chip stage. */
  final: 'SENT' | 'ACCEPTED' | 'COMPLETED' | 'REJECTED' | 'REFUSED' | 'NO RESPONSE';
}

export interface ImageInfo {
  imageId: number;
  status: 'receiving' | 'ok' | 'bad' | 'incomplete';
  chunksHave: number;
  chunksTotal: number;
  length: number;
  crc32Hex: string;
  computedCrc32Hex: string | null;
  capturedUtcMs: number | null;
  url: string | null;
  detail: string;
}

/** The attitude at capture of a cached picture: found (with where it came from) or a definite "none found" with the reason. */
export type StoredAttitude =
  | { found: true; q: [number, number, number, number]; sampleUtcMs: number; offsetMs: number; session: string }
  | { found: false; reason: 'no-telemetry' | 'session-log-missing' | 'no-capture-time'; searchedAtMs: number; sessionsSearched: number };

/** One picture known to the ground for a target: reported by the craft's last LIST_IMAGES and/or held in the verified cache. */
export interface ImageCatalogEntry {
  imageId: number;
  length: number;
  crc32Hex: string;
  /** Clock of the craft's computer. */
  capturedUtcMs: number | null;
  /** The same moment in mission time, or null when it is unknown. It differs when the mission clock was moved or runs faster. */
  capturedMissionMs: number | null;
  /** In the craft's last image list. */
  onBoard: boolean;
  /** A verified copy is in the ground cache. */
  retrieved: boolean;
  url: string | null;
  /** Null until resolved (not retrieved yet, or the search has not run). */
  attitude: StoredAttitude | null;
}

export interface ChannelView {
  id: string;
  unit: string;
  group: string;
  part: string;
  value: number | null;
  band: Band;
  quality: string;
  stale: boolean;
  ageMs: number;
}
export interface ChannelFull extends ChannelView {
  physical: number | null;
  simulated: number | null;
  effective: number | null;
  source: string;
  policy: string;
  override: { value: number; expiresAtMs: number } | null;
}

export interface NextEvent { kind: string; inS: number; tS: number }
export interface HistoryPoint { t: number; v: number | null; playback: boolean }
export interface HistoryFull { t: number; physical: number | null; simulated: number | null; effective: number | null; playback: boolean }

/** Unit vectors in the inertial frame of date, for drawing beside an attitude in the same frame. The zenith is opposite to [nadir]. */
export interface OrbitDirections {
  /** to the center of the Earth */
  nadir: [number, number, number];
  sun: [number, number, number];
  /** direction of flight, at a right angle to nadir; null until two positions have arrived */
  inTrack: [number, number, number] | null;
}

export interface GpsView {
  /** a live GPS packet arrived within the staleness window */
  fresh: boolean;
  ageMs: number | null;
  /** simulated (modeled) sub-satellite point from the schedule track */
  sim: { latDeg: number; lonDeg: number; altKm: number; speedKmS: number } | null;
  /** where the Earth, the Sun and the direction of flight are, at the time of the attitude shown; null for a craft without an inertial attitude */
  directions: OrbitDirections | null;
  receiverState: number;
  receiverText: string;
  receiverEnabled: boolean;
  /** the craft says its receiver is a model, not hardware */
  receiverSimulated: boolean;
  /** the real-coordinates switch as the craft reports it */
  realSent: boolean;
  satsInView: number | null;
  satsUsed: number | null;
  meanCn0DbHz: number | null;
  hAccM: number | null;
  fixAgeS: number | null;
  /** real receiver position, present only while the craft sends it */
  real: { latDeg: number; lonDeg: number; altM: number } | null;
  /**
   * Network (Wi-Fi) position: a separate sensor from the GPS receiver and never merged into [real]. state is the
   * NetPosState name, or null when the craft has not reported the block (older flight side). Coordinates are present only while
   * the real-coordinates switch is on and there is a current position.
   */
  network: { state: number | null; stateText: string; accM: number | null; ageS: number | null; position: { latDeg: number; lonDeg: number; altM: number } | null };
  /** planned track from the schedule, every 30 s: [latDeg, lonDeg]; empty without a schedule track */
  track: [number, number][];
  trackStepS: number;
}

/** Limit state of a row: nominal, caution (yellow limit crossed) or warning (red limit crossed). */
export type LimitState = 'nominal' | 'caution' | 'warning';
export interface SysLimits { redLow?: number | null; yellowLow?: number | null; yellowHigh?: number | null; redHigh?: number | null; min?: number | null; max?: number | null }
/** One numeric row of the Systems tab, as the ground evaluated it. state is null with no limits, or while the value is stale. */
export interface SysRowView { v: number | null; state: LimitState | null; stale: boolean; lim: SysLimits | null; limFrom: 'craft' | 'device' | 'override' | null; min: number | null; max: number | null; trend: (number | null)[]; since: number | null }
export interface SysEvent { t: number; kind: string; text: string; tag?: string; level?: 'caution' | 'warning' | 'clear' | 'ok' | 'stale' | 'info'; /** Set when it is about a command that the instructor sent or tried, so that a classroom can leave it out. */ by?: 'instructor' }
export interface SysView {
  rows: Record<string, SysRowView>;
  /** Rows in caution or warning, worst first, then profile order. */
  master: { count: number; unacked: number; ackedBy: Role | null; ackedAt: ConsolePosition | null; ackedAtMs: number | null;
    items: { mnemonic: string; blockId: string; blockLabel: string; level: 'caution' | 'warning'; since: number; text: string; acked: boolean }[] };
  /** About the last 12 events, newest first, and with them the last 12 about commands of the instructor. Only the instructor gets those about instructor-only commands. */
  events: SysEvent[];
}

/** The phone model behind a target and which device profile its limits come from. */
export interface DeviceView {
  /** Device profile id: 'generic' until a model is reported that has a profile. */
  id: string;
  displayName: string;
  /** Manufacturer and model as the craft reported them in hello; null when it reported none. */
  reported: { manufacturer: string; model: string } | null;
  /** True when the reported model matched a device profile; false means the generic limits are in force. */
  exact: boolean;
  /** The profile's hardware section (per-phone facts). */
  hardware: Record<string, unknown>;
}

/** The spacecraft on a link, as it named itself in hello; null for KLSAT-1, which sends no name. */
export interface CraftIdentity {
  id: string;
  name: string;
  /** What the attitude quaternion is relative to. */
  attitudeReference: 'inertial' | 'bench';
}

/** Where each reading of the Sensors packet comes from: a real sensor, a model, or nothing fitted. */
export type SensorSource = 'physical' | 'simulated' | 'none';
export type SensorSources = Record<'light' | 'pressure' | 'proximity' | 'accel' | 'gyro' | 'mag', SensorSource>;

/** What the craft does by itself, from its newest live Craft status packet. */
export interface Autonomy {
  control: 'OFF' | 'DETUMBLE' | 'SUN_POINTING' | 'WAIT_FOR_SUN' | 'NADIR_POINTING' | 'DRIFT' | 'UNKNOWN';
  /** Why the operating mode last changed. */
  modeReason: 'START' | 'COMMAND' | 'LOW_BATTERY' | 'UNKNOWN';
  /** Angle between the pointing axis and the Sun as the craft's own sensors give it. */
  sunAngleDeg: number | null;
  /** What the craft was told to point at; null for a craft without the pointing command. */
  pointing: 'OFF' | 'SUN' | 'NADIR' | 'UNKNOWN' | null;
  /** Angle between the camera side and the center of the Earth as the craft works it out. */
  nadirAngleDeg: number | null;
}

/** Temperatures from the newest live Craft status packet, degC. */
export interface CraftThermal {
  /** +X, -X, +Y, -Y, +Z, -Z. */
  faces: (number | null)[]; inside: number | null; heaterOn: boolean;
}

/** What the crew switched on the craft, from the newest live Craft status packet. Null for an item this craft does not have. */
export interface CraftEquipment {
  heater: 'AUTO' | 'ON' | 'OFF' | 'UNKNOWN' | null;
  gyro: 'MAIN' | 'SPARE' | 'UNKNOWN' | null;
  /** RELAY is the lowest rate, for the way over a relay spacecraft. A craft without it refuses the setting (RadioView.relayBitRateBps). */
  downlinkRate: 'HIGH' | 'LOW' | 'RELAY' | 'UNKNOWN' | null;
  cameraCover: 'OPEN' | 'CLOSED' | 'UNKNOWN' | null;
}

/** The receiver of the modeled radio link as the station reads it. Signal values are null while there is no signal. */
export interface RadioView {
  /** cable: nothing is modeled, every frame arrives. none: no signal. weak: a signal, but under what the decoder needs. */
  state: 'cable' | 'none' | 'weak' | 'locked';
  frequencyHz: number; bitRateBps: number; requiredEbN0Db: number;
  /** The rate of the setting RELAY; absent when the craft has none. */
  relayBitRateBps?: number;
  /** Where the dish points now. While it tracks it follows the station's prediction of the craft; stowed, off or broken, it can point elsewhere. Null while nothing is modeled. */
  dish: { azDeg: number; elDeg: number } | null;
  /** Signal power at the LNA input. */
  carrierDbm: number | null;
  ebN0Db: number | null; marginDb: number | null;
  dopplerHz: number | null;
}

/** One of several ground sites, as far as the ground itself can know it. */
export interface SiteView {
  id: string; name: string;
  /** The selected site: it transmits, and the station views and commands are about it. */
  radiates: boolean;
  /** The spacecraft that the dish follows. Another one gets nothing from this site. Absent while only one spacecraft has a modeled radio. */
  follows?: 'sim' | 'phone';
  state: RadioView['state'];
  marginDb: number | null;
  dish: RadioView['dish'];
  /** The pass in progress or the next one, from the site's own prediction. Times are mission time in UTC. */
  pass: { aosMs: number; losMs: number; maxElevationDeg: number } | null;
}

/** A relay spacecraft, as far as the ground can know it. */
export interface RelayView {
  id: string; name: string;
  /** Commands go through this relay and not through a ground site, and its ground terminal receives. */
  inUse: boolean;
  /** The relay can see the craft now by the ground's own orbit prediction. */
  isInView: boolean;
  /** The present or next time in view, from the ground's own orbit prediction. Times are mission time in UTC. Null when none comes soon. */
  window: { fromMs: number; toMs: number } | null;
  /** What the ground terminal reads from its receiver. Without a signal, and while the relay is not in use, the state is `none`. */
  state: 'none' | 'weak' | 'locked';
  ebN0Db: number | null; marginDb: number | null;
  /** One way: ground terminal, relay, craft. Null while the relay cannot see the craft. */
  delayMs: number | null;
  /**
   * What the ground expects now for a craft that points to nadir, at the bit rate `bitRateBps` from the craft: the one
   * that it receives, else the one that the craft last reported, else the usual one. Null while the relay cannot see the
   * craft. C/N0 in dB-Hz for the hop between relay and craft, the hop between ground terminal and relay, and both together.
   */
  expected: { bitRateBps: number; forward: RelayBudgetView; return: RelayBudgetView } | null;
}
export interface RelayBudgetView { craftHopCn0DbHz: number; feederCn0DbHz: number; cn0DbHz: number; marginDb: number }

/** The next passes for which two spacecraft need one dish. */
export interface DishPlanView {
  /** False while the spacecraft are at different mission times. Their passes cannot be compared then, and `conflicts` is empty. */
  isSameTime: boolean;
  /** Earliest first. Times are mission time in UTC. */
  conflicts: {
    site: string; siteName: string;
    /** Both spacecraft are above the mask. */
    fromMs: number; toMs: number;
    /** The one that rises first is first. */
    passes: { target: 'sim' | 'phone'; name: string; aosMs: number; losMs: number; maxElevationDeg: number }[];
  }[];
}

/** A pass with recorded tracking data, as `/api/tracking` lists it. Times are mission time in UTC. */
export interface TrackingPass {
  id: string;
  target: 'sim' | 'phone';
  startUtcMs: number; endUtcMs: number;
  /** Moments recorded, each with angles, frequency, power and C/N0. */
  samples: number;
  /** Highest elevation of the dish while the receiver was locked. */
  maxElevationDeg: number;
}

/** The true state of the modeled link. Instructor only: it gives away the craft's real position and attitude. */
export interface LinkTruthView {
  counts: { down: { arrived: number; lost: number }; up: { arrived: number; lost: number } };
  /** Null while the link is a cable. Margins are null while no signal can pass. */
  now: {
    transmitting: boolean; azDeg: number; elDeg: number; rangeKm: number;
    /** Null while the dish follows another spacecraft. */
    pointingErrorDeg: number | null;
    antenna: { index: number; offAxisDeg: number; gainDbi: number };
    downMarginDb: number | null; upMarginDb: number | null;
  } | null;
  /** The path through the relay in use. Absent without one. Margins are null while the relay cannot see the craft or no signal passes. */
  relay?: { id: string; isBehindEarth: boolean; isInView: boolean; rangeKm: number; antenna: { index: number; offAxisDeg: number; gainDbi: number }; downMarginDb: number | null; upMarginDb: number | null };
}

/** How long ago the ground received a reading, and whether that is too long ago to take it for the present state. */
export interface ReadingAge { ageMs: number; stale: boolean }

export interface View {
  /** Null while the craft declares no radio (KLSAT-1 and phones never do). */
  radio: RadioView | null;
  /** Null while the craft declares no radio. */
  receiveChain: ReceiveChainView | null;
  /** Transmit chain, site power, dish and rain gauge. Absent while no radio is modeled. */
  stationEquipment?: StationEquipmentView;
  /** The station's functions and their status, read from what the equipment views show. Absent while no radio is modeled, on a cable, and before the first reading. */
  resources?: ResourceView[];
  /** Every ground site. Absent with one site and one spacecraft. */
  sites?: SiteView[];
  /** Every relay spacecraft. Absent without one, on a cable and while no radio is modeled. */
  relays?: RelayView[];
  /** Absent while only one spacecraft has a modeled radio. */
  dishPlan?: DishPlanView;
  /** The last 50 contacts, newest first. Absent while no radio is modeled. */
  contacts?: ContactRecord[];
  /** Null while the craft sends no thermal block (KLSAT-1 never does). */
  thermal: CraftThermal | null;
  /** Null while the craft sends no control block (KLSAT-1 never does). */
  autonomy: Autonomy | null;
  /** Null for a craft without the equipment command. Its age is that of `autonomy`. */
  equipment: CraftEquipment | null;
  /** Per-sensor sources from the newest live Sensors packet; null while the craft sends none (KLSAT-1 never does). */
  sensorSources: SensorSources | null;
  /** The ages of the three readings above; null for a reading that is null. */
  readingAges?: { sensorSources: ReadingAge | null; autonomy: ReadingAge | null; thermal: ReadingAge | null };
  target: TargetId;
  sourceLabel: 'SIM' | 'PHONE' | 'REPLAY' | 'SIM RX' | 'HACKRF';
  connected: boolean;
  build: string | null;
  mode: string | null;
  linkMode: string | null;
  contact: string;
  contactFresh: boolean;
  sun: string;
  clockS: number | null;
  clockEstimated: boolean;
  /** 'schedule' = mission elapsed time counts from the schedule receipt; 'none' = no schedule on the craft, clockS is null. */
  metKind: 'schedule' | 'none';
  /** Server time at which this view was built; consoles tick UTC from it. */
  serverNowMs: number;
  nextEvent: NextEvent | null;
  /** The schedule last uploaded to this target (mission seconds), for the contact timeline; null before any upload. */
  schedule: { validForS: number; rate: number; initial: { contact: boolean; sun: number }; events: { tS: number; kind: string }[] } | null;
  frameAgeMs: number | null;
  stale: boolean;
  /**
   * Power save as the console can know it: active = the craft last reported POWER_SAVE mode; asleep = active, MISSION link and the schedule
   * says out of contact, so a closed link is expected. nextContactInS counts down to the next AOS in real seconds (null if none).
   */
  powerSave: {
    active: boolean; asleep: boolean; nextContactInS: number | null;
    /** contact handshake: armed "hold at next contact", end of the active hold, and whether a procedure holds */
    hold: { armedS: number | null; untilMs: number | null; procedure: boolean };
    /** until when the craft said its radio is off */
    radioOffUntilMs: number | null;
    /** from the device profile, for display only */
    radioControl: 'app' | 'none';
  };
  /** GPS packet (APID 10) as last received plus the planned ground track. Null before the first GPS packet and the first schedule. */
  gps: GpsView;
  channels: ChannelView[];
  subsystems: Record<string, { label: string; value: string }[]>;
  parts: Record<string, Record<string, string>>;
  attitude: { q: [number, number, number, number]; stale: boolean; ageMs: number } | null;
  commands: CommandRecord[];
  /** Command timeline of this target, newest first. Instructor commands are only in the instructor's view, and there without SET_FAULT. */
  timeline: TimelineRow[];
  /** Set while commands to this target are on hold. */
  commandHold: CommandHold | null;
  /** Commands that wait for contact. Absent for a target that never takes a command, such as a replay. */
  commandQueue?: CommandQueueView;
  /** Command plans of the passes. Absent for a target that never takes a command. */
  commandPlans?: CommandPlansView;
  /** Every try to send a command, newest first. What the instructor did to the simulator is left out, see operatorAudit. */
  commandAudit: CommandAttempt[];
  images: ImageInfo[];
  transfers: FileTransfer[];
  /** Last LIST_IMAGES result merged with the verified cache, newest first. Survives restarts. */
  imageCatalog: ImageCatalogEntry[];
  imageListedAtMs: number | null;
  /** Whether the stored list matches housekeeping, and what the ground is doing when it does not. */
  imageListStatus: ImageListStatus;
  /** Times the flight socket was down (simulator or phone restarted, Wi-Fi lost). endMs null while still down. */
  linkGaps: { startMs: number; endMs: number | null }[];
  playback: { count: number; firstUtcMs: number | null; lastUtcMs: number | null; receivedAtMs: number | null; freshAfter: number;
    frames: { utcMs: number; mode: string; soc: number | null; contact: string; sun: string }[]; sunCounts: Record<string, number> };
  history: HistoryPoint[];
  /** Systems tab: limits, trends, master caution and the event log. */
  sys: SysView;
  /** Phone model and device profile in force for this target. */
  device: DeviceView;
  canCommand: boolean;
  refuseReason: string | null;
  /** GO / NO-GO board of this target: EPS, COMMS, PAYLOAD. */
  board: BoardEntry[];
  /** When FLIGHT last polled the board, or null. */
  polledAtMs: number | null;
  /** Procedure run of the viewer's position on this target, the active runs of the others, and the last reports. */
  procedures: ProcedureView;
}

/** The simulated ground network between mission control and the uplink. */
export interface NetworkView {
  machines: { id: string; site: string; ip: string; name: string | null; /** Bundle node number. */ node: number | null }[];
  /** Frames that a capture export would hold now. */
  frames: number;
  /** Last lines of the bundle logs of all machines, oldest first. The mission folder has all of them in bundles.jsonl. */
  bundles: {
    atMs: number; machine: string; action: 'created' | 'received' | 'forwarded' | 'delivered' | 'retry' | 'dropped'; reason: string | null;
    over: 'tcpcl' | 'ltp' | null; source: string | null; destination: string | null; sequence: string | null; integrity: string | null; bytes: number;
  }[];
}

export interface InstructorView {
  channels: ChannelFull[];
  history: HistoryFull[];
  commands: CommandRecord[];
  packets: { t: number; dir: 'rx' | 'tx'; target: TargetId; hex: string; summary: string }[];
  events: { t: number; kind: string; target?: TargetId; detail?: unknown }[];
  /** Simulated failures this ground switched on and the craft confirmed, by dictionary number. */
  faults: number[];
  /** Null while the craft declares no radio. */
  link: LinkTruthView | null;
  /** What is broken at the ground station, and the real rain. Absent while no radio is modeled. */
  stationTruth?: StationTruthView;
  schedule: ScheduleInfo;
  lastExport: string | null;
  capabilities: unknown;
  scheduleAck: { sentAtMs: number; ackAtMs: number | null; missionId: string } | null;
}

export interface ScheduleInfo {
  current: unknown;
  currentMeta: unknown;
  currentSource: string;
  pending: unknown | null;
  pendingMeta: unknown | null;
  linkModeConfigured: 'MISSION' | 'ENGINEERING';
}

export type Cop1Directive =
  | 'init-ad' | 'init-ad-clcw' | 'init-ad-unlock' | 'init-ad-set-vr' | 'terminate' | 'resume'
  | 'set-vs' | 'set-window' | 'set-t1' | 'set-limit' | 'set-timeout-type' | 'auto-start';
/** The extended procedures of the frame security, plus use-sa (the ground switches) and change-key (every step for one channel). */
export type LinkProcedure =
  | 'otar' | 'activate-keys' | 'deactivate-keys' | 'destroy-keys' | 'verify-keys' | 'key-inventory'
  | 'create-sa' | 'rekey-sa' | 'start-sa' | 'stop-sa' | 'expire-sa' | 'delete-sa' | 'sa-status' | 'read-arsn' | 'set-arsn' | 'set-arsn-window'
  | 'ping' | 'log-status' | 'dump-log' | 'erase-log' | 'self-test' | 'reset-alarm'
  | 'use-sa' | 'change-key';
/** counter: the new sequence number of set-arsn. change-key takes the association in use, and optionally the ID of the new key. */
export interface LinkProcedureArgs { masterKeyId?: number; keyIds?: number[]; keyId?: number; spi?: number; counter?: number; window?: number }

/** Header fields of one frame. A frame that could not be decoded has no channel. */
export interface LinkFrameRecord {
  atMs: number; direction: 'up' | 'down'; vc: number | null; type: 'AD' | 'BC' | 'BD' | 'TM' | 'idle' | 'unreadable';
  count: number | null; flags: string[]; length: number; result: string;
}

/** The space link of a craft that uses transfer frames. */
export interface SpaceLinkView {
  scid: number;
  down: {
    sync: 'none' | 'locked'; frames: number; lost: number; uncorrectable: number; correctedSymbols: number; crcErrors: number;
    channels: { vc: number; name: string; frames: number; idle: number; gaps: number; lastCount: number | null; ageMs: number | null; packets: number; securityErrors: number }[];
  };
  up: { cltus: number; channels: { vc: number; name: string; service: 'AD' | 'BD'; frames: number }[] };
  clcw: { ageMs: number; vc: number; noRf: boolean; noBitLock: boolean; lockout: boolean; wait: boolean; retransmit: boolean; farmB: number; reportValue: number } | null;
  fop: {
    state: 1 | 2 | 3 | 4 | 5 | 6; stateName: string; vs: number; nnr: number; waiting: number; sent: number; window: number; t1Ms: number; limit: number;
    transmissions: number; timeoutType: 0 | 1; suspended: number; autoStart: boolean; lastAlert: { code: string; text: string; atMs: number } | null;
    /** Commands that COP-1 holds without a confirmation. Frames of key procedures do not count. */
    commands: number;
  };
  /** Only for roles that see security. */
  security?: LinkSecurityView;
  /** The latest frames, newest first. */
  recent: LinkFrameRecord[];
}
export interface LinkSecurityView {
  /** The keys are the public ones of the software, so they protect nothing. */
  trainingKeys: boolean;
  /** Why the security of the link does not work until it is resynchronized, or until the craft is switched to plain packets. Absent when it works. */
  problem?: string;
  fsr: { ageMs: number; alarm: boolean; badSequence: boolean; badMac: boolean; badSa: boolean; lastSpi: number; sequence: number } | null;
  associations: {
    spi: number; service: 'authentication' | 'authenticated encryption'; channel: string; state: 'unkeyed' | 'keyed' | 'operational';
    keyId: number | null; sequence: number; window: number | null; inUse: boolean;
    /** The craft has it operational, as far as the ground knows. */
    craftStarted: boolean;
    /** The association in use whose place this one can take, or null. */
    standbyFor: number | null;
  }[];
  keys: { id: number; kind: 'master' | 'session'; state: 'pre-active' | 'active' | 'deactivated' | 'destroyed'; craftState: string | null; verifiedAtMs: number | null; usedBy: number[] }[];
  /** Oldest first. */
  procedures: { id: number; name: string; atMs: number; state: 'waiting' | 'done' | 'failed'; detail: string }[];
}

export interface Snapshot {
  station?: StationView;
  type: 'state';
  role: Role;
  /** Position of the console this snapshot goes to. */
  position: ConsolePosition;
  /** The authority table, keyed by position. */
  positions: Record<ConsolePosition, PositionInfo>;
  nowMs: number;
  mission: { id: string; station: unknown; ootk: string; protocol: number };
  pairing: { token: string; expiresAtMs: number; hosts: string[]; port: number; devToken: boolean };
  selected: TargetId | null;
  targets: Record<TargetId, { connected: boolean; build: string | null; craft: CraftIdentity | null; frameAgeMs: number | null }>;
  view: View | null;
  /** Set while a past session is open for replay (see replay.ts); the replay target is then selectable and shown as REPLAY. */
  replay: ReplayStatus | null;
  /** The security log, newest first. Only for CYBER, FLIGHT and the instructor. */
  security?: SecurityEvent[];
  /** Security incidents, newest first. Sent to the consoles that get the security log. */
  incidents?: Incident[];
  /** Findings of the analysis, newest first. For every console. */
  findings?: Finding[];
  /** The simulated network that carries the commands. Sent to the consoles that get the security log, and absent when it is off. */
  network?: NetworkView;
  /** The space links in use, by target. */
  links?: Partial<Record<TargetId, SpaceLinkView>>;
  /** The craft that get plain packets although they offer frames (link_plain). Absent when there is none. */
  plainLinks?: ('sim' | 'phone')[];
  /** True when this console views the replay target (it opened the replay or chose it); other consoles keep their live target. */
  replayViewing: boolean;
  instructor?: InstructorView;
  /** Ground station interface statistics (per craft link and connected consoles). */
  interfaces: import('./interfaces').InterfacesView;
}

export type CommandMessage = { type: 'command'; /** Past COP-1: no confirmation and no repeat. Works without its service. */ expedited?: boolean; name: 'PING' | 'CAPTURE' | 'LIST_IMAGES' | 'SET_MODE' | 'GET_IMAGE' | 'SET_GPS' | 'SET_POINTING' | 'SET_EQUIPMENT'; /** SET_POINTING: 0 off, 1 Sun, 2 nadir. */ pointing?: 0 | 1 | 2; /** SET_EQUIPMENT: item and setting numbers of equipment.ts. */ item?: number; setting?: number; gpsReceiver?: boolean; gpsReal?: boolean; mode?: 0 | 1 | 2; engineeringIntervalS?: number; imageId?: number; confirmed?: boolean; /** Send it through a command hold, for this reason (FLIGHT or the instructor). */ holdOverride?: string };

/** A picture on its way as a file (CFDP), or one of the last ones that ended. Offsets and sizes are octets; times are of the ground's clock. */
export interface FileTransfer {
  transaction: number;
  /** Null until the spacecraft said which picture it is. */
  imageId: number | null;
  name: string | null;
  state: 'requested' | 'receiving' | 'complete' | 'bad' | 'canceled' | 'failed';
  /** Who gave GET_IMAGE. Null when this ground does not know, as after a lost answer. */
  sentBy: { role: Role; position: ConsolePosition } | null;
  size: number | null;
  received: number;
  /** Missing parts [from, to), at most 32. */
  gaps: [number, number][];
  /** NAK PDUs sent. */
  nakCount: number;
  startedAtMs: number;
  lastPduAtMs: number | null;
  /** Stands still without contact. */
  frozen: boolean;
  suspended: boolean;
  /** Why it did not complete: a CFDP condition code by name, spacecraftRestarted, numberReused or filesNotOffered. */
  condition: string | null;
  endedAtMs: number | null;
}
export type FileAction = 'suspend' | 'resume' | 'cancel' | 'report';

/** Messages from the console to the server. */
export type ClientMessage =
  | { type: 'station_open' }
  | { type: 'station_mode'; mode: 'bench' | 'hackrf' | 'off' }
  | { type: 'select'; target: TargetId | null }
  | CommandMessage
  | { type: 'resend'; commandId: number; holdOverride?: string }
  /** Act on a file transfer (PAYLOAD, FLIGHT or the instructor). */
  | { type: 'file_action'; target?: 'sim' | 'phone'; transaction: number; action: FileAction }
  /** Stop commands to the selected target, or allow them again (CYBER or the instructor). Placing needs a reason. */
  | { type: 'command_hold'; action: 'place' | 'lift'; reason?: string }
  /** Queue a command for the selected target until contact. A hazardous one needs its confirmation now. */
  | { type: 'command_queue'; action: 'add'; command: CommandMessage; /** Drop it when it did not go out in this time. */ expiresInS?: number }
  | { type: 'command_queue'; action: 'remove'; id: number }
  /** `to` is the new place in the queue, from 0. */
  | { type: 'command_queue'; action: 'move'; id: number; to: number }
  | { type: 'command_queue'; action: 'pause'; reason?: string }
  /** resume sends a command that failed again, skip drops it and goes on, clear drops every command that is not out. */
  | { type: 'command_queue'; action: 'resume' | 'skip' | 'clear' }
  /** The command plan of a pass. FLIGHT and the instructor approve and withdraw; whoever may send a command may plan it. */
  | ({ type: 'command_plan' } & import('./commandPlan').PlanMessage)
  /** Shared security incidents. CYBER and the instructor open, link and close; FLIGHT adds notes too. Event ids are those of the security log. */
  | { type: 'incident'; action: 'open'; title: string; eventIds?: number[] }
  | { type: 'incident'; action: 'note'; id: number; text: string }
  /** CYBER, FLIGHT or the instructor says who handles it; null: nobody. */
  | { type: 'incident'; action: 'assign'; id: number; owner: { position: IncidentOwner['position']; name?: string | null } | null }
  | { type: 'incident'; action: 'link'; id: number; eventIds: number[] }
  | { type: 'incident'; action: 'close'; id: number; finding: string }
  /** Findings of the analysis. ANALYSIS writes and withdraws, FLIGHT confirms, the instructor does all. */
  | { type: 'finding'; action: 'add'; title: string; text: string; period?: { fromMs: number; toMs: number } | null; channels?: string[] }
  | { type: 'finding'; action: 'acknowledge'; id: number }
  | { type: 'finding'; action: 'withdraw'; id: number; reason: string }
  /** runId: the run to control, without it that of the console's own position. FLIGHT and the instructor may pause, resume and abort the runs of others. */
  | { type: 'proc'; action: RunAction; procedureId?: string; singleStep?: boolean; text?: string; runId?: string }
  | { type: 'new_token' }
  | { type: 'ack_caution' }
  | { type: 'set_position'; position: ConsolePosition }
  /** HOLD control of the contact handshake: arm (or apply at once) a hold of durationS, or release and disarm. */
  | { type: 'contact_hold'; action: 'arm' | 'release'; durationS?: number; target?: 'sim' | 'phone' }
  /** COP-1 of the uplink (COMMS, FLIGHT or the instructor). Times are in ms. */
  | { type: 'cop1'; target: TargetId; directive: Cop1Directive; value?: number; /** For auto-start. */ on?: boolean }
  /** Keys and security associations (CYBER or the instructor). */
  | ({ type: 'linkSecurity'; target: TargetId; procedure: LinkProcedure } & LinkProcedureArgs)
  /** Give both ends of a space link their first keys and associations again (instructor). */
  | { type: 'link_reset'; target: TargetId }
  /** Use plain packets for a craft that offers frames, or end that. The ground drops the present connection and the craft connects again (instructor). */
  | { type: 'link_plain'; target: 'sim' | 'phone'; on: boolean }
  | { type: 'go_status'; status: GoStatus }
  | { type: 'poll' }
  | { type: 'override'; channel: number; value: number; durationS: number }
  | { type: 'clear_override'; channel: number }
  /** Break or repair a part of a craft that models its hardware; fault is a number of the dictionary enum. */
  | { type: 'fault'; fault: number; active: boolean }
  | { type: 'link_mode'; mode: 'MISSION' | 'ENGINEERING' }
  | { type: 'schedule_generate'; options?: { rate?: number; fromIso?: string; linkMode?: 'MISSION' | 'ENGINEERING'; fixture?: 'timer'; latDeg?: number; lonDeg?: number; altM?: number; maskDeg?: number } }
  /** The ground station's equipment (FLIGHT, COMMS or the instructor). `mute` is on when the converter sends nothing. */
  | { type: 'station_switch'; device: StationSwitch; on: boolean; target?: 'sim' | 'phone' }
  | { type: 'station_dish'; mode: 'stow' | 'track'; target?: 'sim' | 'phone' }
  /** Shed (`on` false) or restore a load behind the UPS, named as in `stationEquipment.power.loads` (FLIGHT, COMMS or the instructor). */
  | { type: 'station_load'; load: string; on: boolean; target?: 'sim' | 'phone' }
  /** Hand over to another ground site: it transmits from now on, and the station views and commands are about it (FLIGHT, COMMS or the instructor). */
  | { type: 'station_select'; site: string; target?: 'sim' | 'phone' }
  /** Sends and receives through this relay spacecraft from now on, or with null through the selected ground site again. */
  | { type: 'station_relay'; relay: string | null; target?: 'sim' | 'phone' }
  /** The dish of a site follows this spacecraft from now on; another one that it followed waits (FLIGHT, COMMS or the instructor). */
  | { type: 'station_assign'; site: string; target?: 'sim' | 'phone' }
  /** Break or repair a part of the ground station, and start or stop a shower over it (instructor). */
  | { type: 'station_fault'; fault: StationFault; active: boolean; target?: 'sim' | 'phone' }
  | { type: 'station_rain'; action: 'start' | 'stop'; peakMmH?: number; durationS?: number; target?: 'sim' | 'phone' }
  | { type: 'schedule_load_bundled' }
  | { type: 'schedule_send' }
  /**
   * Move the craft to another moment: a schedule that starts exactly at utcMs is made and sent at once (instructor). Position, light and
   * passes follow. The link mode and the battery stay as the craft last reported them. rate is simulated seconds per real second.
   */
  | { type: 'time_set'; utcMs: number; rate?: number }
  | { type: 'export_evidence' }
  | { type: 'iface_disconnect'; target: TargetId }
  | { type: 'iface_reset'; target: TargetId }
  | { type: 'replay_open'; session: string; source?: 'phone' | 'sim' | 'bench' | 'hackrf' }
  | { type: 'replay_close' }
  | { type: 'replay_leave' }
  | { type: 'replay_play' }
  | { type: 'replay_pause' }
  | { type: 'replay_speed'; speed: number }
  | { type: 'replay_seek'; ms: number }
  | { type: 'replay_next' };

export type ServerMessage = Snapshot | { type: 'notice'; level: 'info' | 'error'; text: string };

export interface ReplayMarker { t: number; kind: 'limit' | 'mode' | 'command'; level: string; text: string; /** Set for a command that the instructor sent. */ by?: 'instructor' }
export interface ReplayStatus {
  session: string; label: string; source: 'phone' | 'sim' | 'bench' | 'hackrf';
  startMs: number; endMs: number; positionMs: number; speed: number; playing: boolean; finished: boolean;
  /** windows where the housekeeping said contact YES */
  contacts: { startMs: number; endMs: number }[];
  markers: ReplayMarker[];
  packets: number; fed: number;
  /** the device profile came from the session's own hello (true) or is the current one (false) */
  recordedDevice: boolean;
}
