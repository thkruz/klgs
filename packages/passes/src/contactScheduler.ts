// Moved from ootk 8.5.0 (AGPL-3.0-or-later), which keeps the visibility and orbit math.
import { AccessCalculator } from 'ootk';
import type { AccessConstraints, AccessWindow, GroundStation, Milliseconds, Satellite } from 'ootk';
import { byStart } from './conflicts';
import { selectContacts, splitHandovers } from './contactSelection';
import type { ContactCandidate } from './contactSelection';
import { contactGaps } from './contactTimes';
import { ScheduledContact } from './scheduledContact';
import type { TimeWindow } from './scheduledContact';

/**
 * Strategy for selecting contacts when conflicts occur.
 */
export enum ContactSelectionStrategy {
  /** Prefer contacts with higher max elevation (better link quality) */
  MAX_ELEVATION = 'maxElevation',
  /** Prefer longer duration contacts */
  LONGEST_DURATION = 'longestDuration',
  /** Prefer higher priority contacts (user-defined priority) */
  PRIORITY = 'priority',
  /** Prefer earlier contacts (first come, first served) */
  EARLIEST = 'earliest',
  /**
   * Maximize total scheduled contact time: the LONGEST_DURATION greedy pass followed by a
   * remove-one, greedy-refill exchange search that keeps any change that strictly increases total
   * time without using lower-priority contacts. A heuristic, not a proven optimum.
   */
  MAX_TOTAL_TIME = 'maxTotalTime',
}

/**
 * Configuration options for contact scheduling.
 */
export interface ScheduleOptions {
  /** Access constraints to apply (from AccessCalculator) */
  accessConstraints?: AccessConstraints;

  /** Strategy for resolving conflicts (default: MAX_ELEVATION) */
  selectionStrategy?: ContactSelectionStrategy;

  /** Minimum contact duration in milliseconds (default: 60000 = 1 minute) */
  minContactDuration?: Milliseconds;

  /** Maximum contacts per satellite (default: unlimited) */
  maxContactsPerSatellite?: number;

  /** Maximum contacts per station (default: unlimited) */
  maxContactsPerStation?: number;

  /** Required gap between contacts at same station in ms (default: 0) */
  stationHandoverTime?: Milliseconds;

  /**
   * User-defined priority function for satellites (higher = more important). Priority always
   * dominates: a higher-priority contact is chosen before any lower-priority one, whatever the
   * strategy's quality measure.
   */
  satellitePriority?: (satellite: Satellite) => number;

  /**
   * User-defined priority function for stations (higher = preferred). Tie-breaker only: used when
   * satellite priority and the strategy's quality measure are equal.
   */
  stationPriority?: (station: GroundStation) => number;

  /** Maximum concurrent contacts per station - global default (default: 1) */
  maxConcurrentPerStation?: number;

  /** Per-station override for concurrency limit based on sensor capabilities */
  stationConcurrencyLimit?: (station: GroundStation) => number;

  /**
   * Allow satellite handover between stations (default: false). When true, overlapping access
   * windows of one satellite at different stations are split at the midpoint of each overlap so
   * the pass can continue at the next station.
   */
  allowHandover?: boolean;

  /**
   * A satellite may be in at most one contact at any instant (default: true). Prevents one
   * satellite being scheduled at two stations over the same interval, which would double-count
   * coverage. Set false to allow simultaneous multi-station contacts (for example multistatic
   * tracking). Independent of `allowHandover`.
   */
  oneContactPerSatellite?: boolean;

  /** Minimum duration at each station during handover in ms (default: 60000) */
  minHandoverDuration?: Milliseconds;

  /** Time step for access calculation in milliseconds (default: 10000) */
  accessStepMs?: number;
}

/**
 * Per-satellite coverage statistics.
 */
export interface SatelliteCoverageStats {
  /** The satellite */
  satellite: Satellite;
  /** Number of contacts scheduled */
  contactCount: number;
  /** Total contact time in milliseconds */
  totalContactTime: number;
  /** Coverage percentage (contact time / total window) */
  coveragePercent: number;
  /** Coverage gaps for this satellite */
  gaps: TimeWindow[];
}

/**
 * Per-station utilization statistics.
 */
export interface StationCoverageStats {
  /** The ground station */
  station: GroundStation;
  /** Number of contacts scheduled */
  contactCount: number;
  /** Total contact time in milliseconds */
  totalContactTime: number;
  /** Utilization percentage (contact time / total window) */
  utilizationPercent: number;
}

/**
 * Coverage statistics for a schedule.
 */
export interface CoverageStatistics {
  /** Total scheduled contact time in milliseconds */
  totalContactTime: number;
  /** Number of contacts scheduled */
  contactCount: number;
  /** Per-satellite statistics */
  bySatellite: Map<number, SatelliteCoverageStats>;
  /** Per-station statistics */
  byStation: Map<number, StationCoverageStats>;
  /** Overall coverage percentage (time with contact / total time) */
  overallCoveragePercent: number;
  /** Average gap duration in milliseconds */
  averageGapDuration: number;
  /** Maximum gap duration in milliseconds */
  maxGapDuration: number;
}

type Candidate = ContactCandidate & { contact: ScheduledContact };

const contactOf = (w: AccessWindow) => ({ craft: String(w.target.id), site: String(w.observer.id), startMs: w.start.getTime(), endMs: w.end.getTime() });

/**
 * Static utility class for scheduling satellite contacts with ground stations.
 *
 * ContactScheduler builds on AccessCalculator to create optimal, non-overlapping
 * contact schedules that maximize coverage while respecting station constraints.
 *
 * @example
 * ```typescript
 * const schedule = ContactScheduler.schedule(
 *   [station1, station2],
 *   [sat1, sat2, sat3],
 *   new Date(),
 *   new Date(Date.now() + 86400000),
 *   {
 *     selectionStrategy: ContactSelectionStrategy.MAX_ELEVATION,
 *     accessConstraints: { minElevation: 10 as Degrees },
 *     stationHandoverTime: 60000 as Milliseconds,
 *     satellitePriority: (sat) => sat.id === 'critical-sat' ? 10 : 1,
 *     stationConcurrencyLimit: (sta) =>
 *       sta.sensors.some(s => s.sensorType === SensorType.PHASED_ARRAY_RADAR) ? 4 : 1,
 *   }
 * );
 *
 * for (const contact of schedule) {
 *   console.log(contact.toString());
 * }
 *
 * // Find gaps for a specific satellite
 * const gaps = ContactScheduler.findCoverageGaps(schedule, sat1);
 *
 * // Get overall statistics
 * const stats = ContactScheduler.getCoverageStatistics(
 *   schedule, [sat1, sat2, sat3], start, end
 * );
 * console.log(`Overall coverage: ${stats.overallCoveragePercent.toFixed(1)}%`);
 * ```
 */
export class ContactScheduler {
  private static readonly DEFAULT_MIN_DURATION_MS_ = 60000;
  private static readonly DEFAULT_STEP_MS_ = 10000;
  private static readonly DEFAULT_PRIORITY_ = 1;

  private constructor() {
    // Static utility class
  }

  /** Finds all access windows, splits them for handovers if allowed, and selects contacts. Sorted by start time. */
  static schedule(stations: GroundStation[], satellites: Satellite[], start: Date, end: Date, options: ScheduleOptions = {}): ScheduledContact[] {
    const stepMs = options.accessStepMs ?? ContactScheduler.DEFAULT_STEP_MS_;
    const minDuration = options.minContactDuration ?? ContactScheduler.DEFAULT_MIN_DURATION_MS_;
    const priorityOf = options.satellitePriority ?? (() => ContactScheduler.DEFAULT_PRIORITY_);
    const channels = options.stationConcurrencyLimit ?? (() => options.maxConcurrentPerStation ?? 1);
    const { stationPriority } = options;

    let windows = stations.flatMap((station) =>
      satellites.flatMap((satellite) => AccessCalculator.calculateAccess(station, satellite, start, end, options.accessConstraints ?? {}, stepMs)));

    if (options.allowHandover) {
      windows = ContactScheduler.splitWindows_(windows, options.minHandoverDuration ?? ContactScheduler.DEFAULT_MIN_DURATION_MS_);
    }

    const candidates = windows
      .filter((w) => w.duration >= minDuration)
      .map((w): Candidate => {
        const contact = new ScheduledContact({ accessWindow: w, priority: priorityOf(w.target as Satellite) });

        return { ...contactOf(w), contact, priority: contact.priority, maxElevationDeg: w.maxElevation };
      });

    return selectContacts(candidates, {
      quality: options.selectionStrategy,
      sitePriority: stationPriority && (({ contact }) => stationPriority(contact.station)),
      setupMs: options.stationHandoverTime,
      channels: ({ contact }) => channels(contact.station),
      oneSitePerCraft: options.oneContactPerSatellite,
      maxPerCraft: options.maxContactsPerSatellite,
      maxPerSite: options.maxContactsPerStation,
    })
      .sort(byStart)
      .map(({ contact }) => contact);
  }

  /**
   * The times in which the satellite has no contact. Without `start` and `end`, only the gaps between its first and last
   * contact count; a satellite without contacts then has none.
   */
  static findCoverageGaps(schedule: ScheduledContact[], satellite: Satellite, start?: Date, end?: Date): TimeWindow[] {
    const own = schedule
      .filter((c) => c.satellite.id === satellite.id)
      .map((c) => ({ startMs: c.scheduledStart.getTime(), endMs: c.scheduledEnd.getTime() }))
      .sort(byStart);

    if (own.length === 0 && !(start && end)) {
      return [];
    }

    return contactGaps(own, { startMs: start?.getTime() ?? own[0].startMs, endMs: end?.getTime() ?? own.at(-1)!.endMs })
      .map(({ startMs, endMs }) => ({ start: new Date(startMs), end: new Date(endMs), duration: endMs - startMs }));
  }

  /** Contact time, coverage and gaps for each satellite, for each station and overall. */
  static getCoverageStatistics(schedule: ScheduledContact[], satellites: Satellite[], start: Date, end: Date): CoverageStatistics {
    const windowMs = end.getTime() - start.getTime();
    const timeOf = (contacts: ScheduledContact[]): number => contacts.reduce((sum, c) => sum + c.scheduledDuration, 0);
    const percent = (ms: number): number => (windowMs > 0 ? (ms / windowMs) * 100 : 0);
    const bySatellite = new Map<number, SatelliteCoverageStats>();
    const byStation = new Map<number, StationCoverageStats>();
    const gapTimes: number[] = [];
    let totalContactTime = 0;

    for (const satellite of satellites) {
      const contacts = schedule.filter((c) => c.satellite.id === satellite.id);
      const gaps = ContactScheduler.findCoverageGaps(schedule, satellite, start, end);
      const contactTime = timeOf(contacts);

      bySatellite.set(satellite.id, { satellite, contactCount: contacts.length, totalContactTime: contactTime, coveragePercent: percent(contactTime), gaps });
      totalContactTime += contactTime;
      gapTimes.push(...gaps.map((g) => g.duration));
    }

    for (const id of new Set(schedule.map((c) => c.station.id))) {
      const contacts = schedule.filter((c) => c.station.id === id);
      const contactTime = timeOf(contacts);

      byStation.set(id, { station: contacts[0].station, contactCount: contacts.length, totalContactTime: contactTime, utilizationPercent: percent(contactTime) });
    }

    return {
      totalContactTime,
      contactCount: schedule.length,
      bySatellite,
      byStation,
      overallCoveragePercent: satellites.length > 0 ? Math.min(100, percent(totalContactTime / satellites.length)) : 0,
      averageGapDuration: gapTimes.length > 0 ? gapTimes.reduce((a, b) => a + b, 0) / gapTimes.length : 0,
      maxGapDuration: gapTimes.reduce((a, b) => Math.max(a, b), 0),
    };
  }

  private static splitWindows_(windows: AccessWindow[], minPartMs: number): AccessWindow[] {
    return splitHandovers(windows.map((window) => ({ ...contactOf(window), window })), minPartMs).map(({ contact, startMs, endMs }) =>
      startMs === contact.startMs && endMs === contact.endMs ? contact.window : ContactScheduler.trimWindow_(contact.window, new Date(startMs), new Date(endMs)));
  }

  /** The window cut to new times. If the peak is outside them, the highest point is at the cut and is computed again. */
  private static trimWindow_(original: AccessWindow, start: Date, end: Date): AccessWindow {
    const trimmed = { ...original, start, end, duration: end.getTime() - start.getTime() };
    const peakMs = original.maxElevationTime.getTime();

    if (peakMs < start.getTime() || peakMs > end.getTime()) {
      const edge = peakMs < start.getTime() ? start : end;
      const observer = original.observer as unknown as { rae?: (sat: Satellite, date: Date) => { rng: number; el: number } | null };
      const rae = typeof observer.rae === 'function' ? observer.rae(original.target as Satellite, edge) : null;

      if (rae) {
        trimmed.maxElevation = rae.el as typeof trimmed.maxElevation;
        trimmed.maxElevationTime = edge;
        trimmed.rangeAtMaxEl = rae.rng as typeof trimmed.rangeAtMaxEl;
      }
    }

    return trimmed;
  }
}
