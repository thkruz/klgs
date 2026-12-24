/**
 * Telemetry of one target: the last live packet of each kind and its age, the link mode and the contact state, the recorded frames the
 * spacecraft played back, and gaps in the sequence counts. The mission passes in what its packets mean, the host passes in the clock.
 */
import type { HistoryFull, ReadingAge } from './api';
import type { LinkMode } from './commanding';

/** What telemetry itself reads from a decoded packet. The mission's own packet types add their fields. */
export interface TelemetryPacket { kind: string; seq: number; utcMs: number; /** Recorded earlier and sent now. */ playback?: boolean }
export type PacketOf<P extends TelemetryPacket, K extends string> = Extract<P, { kind: K }>;

/** Something a packet changed that belongs in the event log. */
export interface TelemetryNotice { kind: string; detail?: Record<string, unknown> }

/** What a mission says about its telemetry: P is any decoded packet, K the kinds that are telemetry, S the kind that carries the spacecraft's state. */
export interface TelemetrySet<P extends TelemetryPacket, K extends P['kind'], S extends K> {
  /** The telemetry kinds. A 'frame' shows that the link is alive; a 'detail' does so only on a target whose host sets `everyKindIsFrame`. */
  kinds: Readonly<Record<K, 'frame' | 'detail'>>;
  stateKind: S;
  /** Number of the packet stream; each stream has its own sequence count. */
  stream(p: P): number;
  /** How many packets of one stream were lost between two sequence counts. 0 when the count can not tell. */
  lostBetween(previous: number, current: number): number;
  linkMode(state: PacketOf<P, S>): LinkMode;
  contact(state: PacketOf<P, S>): { text: string; yes: boolean };
  /** The value kept as a trend over time. */
  trend(state: PacketOf<P, S>): Omit<HistoryFull, 't' | 'playback'>;
  /** What to log for a live packet, given the live packet of the same kind before it. */
  notices(p: PacketOf<P, K>, before: PacketOf<P, K> | null): TelemetryNotice[];
}

export interface TelemetryHost {
  now(): number;
  /** Older than this, the state no longer says anything about the link, and a reading is not the present one. */
  staleAfterMs(): number;
  /** The link mode to assume until the spacecraft reports one. */
  configuredLinkMode(): LinkMode;
  event(kind: string, detail?: Record<string, unknown>): void;
  everyKindIsFrame?: boolean;
}

/** The contact state for the console. Not fresh means that no state came in lately on this connection, and then there is no contact. */
export interface ContactState { text: string; fresh: boolean; yes: boolean }

export interface ChannelValue { v: number; at: number }
/** One number the host took from a packet; `pb` marks a recorded one. */
export interface ChannelPoint { id: string; v: number; pb: boolean }

export interface TelemetrySnapshot<P extends TelemetryPacket> {
  last: { packet: P; at: number }[];
  stateOnThisConnection: boolean;
  values: [string, ChannelValue][];
  lastFrameAt: number | null;
  sequence: [number, number][];
  /** Streams heard since the target connected. */
  heard: number[];
  sequenceGaps: number;
  packetsLost: number;
  recorded: P[];
  recordedAt: number | null;
  freshAfterRecorded: number;
  trend: HistoryFull[];
}

/** Recorded frames and trend points kept per target; the oldest goes first. */
export const RECORDED_SIZE = 700;
export const TREND_SIZE = 900;
/** Recorded frames that come in after a longer pause than this are a new playback. */
const PLAYBACK_PAUSE_MS = 5000;

export class TargetTelemetry<P extends TelemetryPacket, K extends P['kind'], S extends K> {
  private readonly latest: Map<string, { packet: P; at: number }>;
  private stateIsCurrent: boolean;
  private readonly values: Map<string, ChannelValue>;
  private frameAt: number | null;
  private readonly sequence: Map<number, number>;
  private readonly heard: Set<number>;
  private gaps: number;
  private lost: number;
  private readonly recordedFrames: PacketOf<P, S>[];
  private recordedAt: number | null;
  private freshAfter: number;
  private readonly trendPoints: HistoryFull[];

  constructor(private readonly set: TelemetrySet<P, K, S>, private readonly host: TelemetryHost, saved?: TelemetrySnapshot<P>) {
    const s = structuredClone(saved);
    this.latest = new Map(s?.last.map((l) => [l.packet.kind, l])); this.values = new Map(s?.values);
    this.stateIsCurrent = s?.stateOnThisConnection ?? false; this.frameAt = s?.lastFrameAt ?? null; this.sequence = new Map(s?.sequence); this.gaps = s?.sequenceGaps ?? 0;
    this.heard = new Set(s?.heard); this.lost = s?.packetsLost ?? 0;
    this.recordedFrames = (s?.recorded ?? []) as PacketOf<P, S>[]; this.recordedAt = s?.recordedAt ?? null; this.freshAfter = s?.freshAfterRecorded ?? 0;
    this.trendPoints = s?.trend ?? [];
  }
  snapshot(): TelemetrySnapshot<P> {
    return structuredClone({
      last: [...this.latest.values()], stateOnThisConnection: this.stateIsCurrent, values: [...this.values], lastFrameAt: this.frameAt, sequence: [...this.sequence], heard: [...this.heard], sequenceGaps: this.gaps, packetsLost: this.lost,
      recorded: this.recordedFrames, recordedAt: this.recordedAt, freshAfterRecorded: this.freshAfter, trend: this.trendPoints,
    });
  }

  /** The target connected again: what it reported before says nothing about contact on this connection. The values stay for display. */
  connected() { this.stateIsCurrent = false; this.heard.clear(); }

  /** Follows the sequence count of a packet that is otherwise not received here, so that it does not count as lost. */
  passOver(p: P) {
    const stream = this.set.stream(p); const previous = this.sequence.get(stream);
    // a lower count in the first packet of a connection is a spacecraft that started again, and says nothing about losses
    const restarted = previous !== undefined && !this.heard.has(stream) && p.seq < previous;
    const lost = previous === undefined || restarted ? 0 : this.set.lostBetween(previous, p.seq);
    if (lost > 0) { this.gaps++; this.lost += lost; }
    this.sequence.set(stream, p.seq); this.heard.add(stream);
  }

  /**
   * Take in a decoded packet of any kind: a kind that is not telemetry only counts in its sequence. `at` is the time the host received
   * it, `points` are the numbers the host took from it.
   */
  receive(p: P, at: number, points: readonly ChannelPoint[] = []) {
    this.passOver(p);
    for (const x of points) if (!x.pb) this.values.set(x.id, { v: x.v, at });
    if (!this.isTelemetry(p)) return;
    if (p.playback) { if (this.isState(p)) this.receiveRecorded(p, at); return; }
    for (const n of this.set.notices(p, this.last(p.kind as K))) this.host.event(n.kind, n.detail);
    this.latest.set(p.kind, { packet: p, at });
    if (this.host.everyKindIsFrame || this.set.kinds[p.kind as K] === 'frame') this.frameAt = at;
    if (this.isState(p)) { this.stateIsCurrent = true; if (this.recordedAt !== null) this.freshAfter++; this.addTrend(p); }
  }

  /** The last live packet of a kind, or null. */
  last<T extends K>(kind: T): PacketOf<P, T> | null { return (this.latest.get(kind)?.packet ?? null) as PacketOf<P, T> | null; }
  receivedAt(kind: K): number | null { return this.latest.get(kind)?.at ?? null; }
  ageMs(kind: K, now = this.host.now()): number | null { const at = this.receivedAt(kind); return at === null ? null : now - at; }
  /** The age of the last live packet of a kind with its stale mark, or null before the first one. */
  age(kind: K, now = this.host.now()): ReadingAge | null { const ageMs = this.ageMs(kind, now); return ageMs === null ? null : { ageMs, stale: ageMs > this.host.staleAfterMs() }; }
  /** Time since anything showed that the link is alive. */
  frameAgeMs(now = this.host.now()): number | null { return this.frameAt === null ? null : now - this.frameAt; }
  /** The last live value of a numeric channel and when it came in. */
  value(id: string): ChannelValue | undefined { return this.values.get(id); }

  /** The spacecraft's state is missing or too old to act on. */
  stale(now = this.host.now()): boolean { return this.age(this.set.stateKind, now)?.stale ?? true; }
  /** As the spacecraft last reported it, however long ago; the configured one until the first report. */
  linkMode(): LinkMode { const state = this.last(this.set.stateKind); return state ? this.set.linkMode(state) : this.host.configuredLinkMode(); }
  contact(): ContactState {
    const state = this.last(this.set.stateKind);
    return !state || !this.stateIsCurrent || this.stale() ? { text: 'NO SIGNAL', fresh: false, yes: false } : { ...this.set.contact(state), fresh: true };
  }

  /** How often a sequence count jumped, and how many packets were lost in all the jumps. */
  get sequenceGaps(): number { return this.gaps; }
  get packetsLost(): number { return this.lost; }
  /** Recorded state frames by the time the spacecraft stamped them, and when the last one came in. */
  get recorded(): readonly PacketOf<P, S>[] { return this.recordedFrames; }
  get recordedAtMs(): number | null { return this.recordedAt; }
  /** Live state frames since the last recorded one. */
  get freshAfterRecorded(): number { return this.freshAfter; }
  /** The mission's trend value, live and recorded, by the time the spacecraft stamped it. */
  get trend(): readonly HistoryFull[] { return this.trendPoints; }

  private isTelemetry(p: P): p is PacketOf<P, K> { return Object.hasOwn(this.set.kinds, p.kind); }
  private isState(p: P): p is PacketOf<P, S> { return p.kind === this.set.stateKind; }

  private receiveRecorded(p: PacketOf<P, S>, at: number) {
    this.recordedFrames.push(p); this.recordedFrames.sort((a, b) => a.utcMs - b.utcMs);
    if (this.recordedFrames.length > RECORDED_SIZE) this.recordedFrames.shift();
    if (this.recordedAt === null || at - this.recordedAt > PLAYBACK_PAUSE_MS) this.host.event('playback_start', { utcMs: p.utcMs });
    this.recordedAt = at; this.freshAfter = 0;
    this.addTrend(p);
  }
  private addTrend(p: PacketOf<P, S>) {
    this.trendPoints.push({ t: p.utcMs, ...this.set.trend(p), playback: !!p.playback });
    this.trendPoints.sort((a, b) => a.t - b.t);
    if (this.trendPoints.length > TREND_SIZE) this.trendPoints.splice(0, this.trendPoints.length - TREND_SIZE);
  }
}
