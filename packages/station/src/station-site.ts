import { fnv1a, randomStreams } from '@klgs/equipment';
import type { RandomStreams } from '@klgs/equipment';
import { STEPS_PER_SECOND } from './front-end';
import { GroundStation } from './ground-station';
import type { GroundStationConfig, GroundStationInput, GroundStationOutput, GroundStationSnapshot } from './ground-station';
import { resourceEvents } from './resources/events';
import { observeStation } from './resources/observe';
import { readResources } from './resources/read';
import type { ResourceEvent, ResourceView } from './resources/types';

/** What a restarted host needs to go on with the same station. */
export interface SiteSaved { station: GroundStationSnapshot; random: ReturnType<RandomStreams['snapshot']> }

/**
 * One station at its place, with what it needs to run: its clock, its random numbers and the readings of its resources.
 * The host steps it, with or without a spacecraft. It knows of one only what the input says it follows and receives.
 */
export class StationSite {
  readonly station: GroundStation;
  private readonly random: RandomStreams;
  private readonly runMs: () => number;
  /** UTC of the mission, which the dish follows. */
  private missionMs: number;
  /** Host time of that UTC: without a time from outside the station's clock goes on from there. */
  private missionAt: number;
  /** The statuses after the last reading. Not saved, so the first one after a start or a restore gives no event. */
  private reading: ResourceView[] | null = null;
  /** The step in which something last changed from outside. The station has met the change only after a later one. */
  private changedStep = 0;
  /** Restored, and its clock has not been set from outside yet. */
  private isRestored: boolean;

  /** `now` is the host's clock, ms. `saved` puts the station back as it was. Time without a host does not count as running time of the equipment. */
  constructor(seed: string, private now: () => number, config: Readonly<GroundStationConfig>, saved?: SiteSaved) {
    this.random = randomStreams(fnv1a(seed));
    this.missionMs = this.missionAt = now(); const startMs = now() - (saved?.station.runMs ?? 0);
    this.runMs = () => this.now() - startMs;
    this.station = new GroundStation({ clock: { runMs: this.runMs, nowMs: () => this.missionMs }, random: this.random }, config, saved?.station);
    // After the devices: some draw a number when they are made.
    if (saved) this.random.restore(saved.random);
    this.isRestored = saved !== undefined;
    this.changed();
  }

  /** The station's own clock: mission time by which it points the dish. */
  get missionTimeMs() { return this.missionMs; }

  /** Running time of the equipment, which goes on over a restart. */
  get runningMs() { return this.runMs(); }

  /** The step of the station's equipment that is due now. */
  private step(): number { return Math.floor((this.runMs() * STEPS_PER_SECOND) / 1000); }

  /** Something changed from outside in the step that is due now. */
  changed() { this.changedStep = this.step(); }

  /** The mission's time is known from outside now. A restored station ran on the host's clock until then, which can be far from it. */
  clockJoined() {
    if (this.isRestored) this.station.clockChanged();
    this.isRestored = false;
  }

  /** Brings the station to the host time `at`. `utcMs` sets its clock; null lets it go on from where it was. */
  update(at: number, utcMs: number | null, input: GroundStationInput): GroundStationOutput {
    this.missionMs = utcMs ?? this.missionMs + (at - this.missionAt);
    this.missionAt = at;
    return this.station.update(input);
  }

  /**
   * Reads the resources and gives each change of status since the last reading.
   * A switch shows its new position before the equipment has run with it. Such a mix reads like a failure, so it is not read.
   */
  readResources(): ResourceEvent[] {
    if (this.step() <= this.changedStep) return [];
    const now = readResources(observeStation(this.station));
    const events = resourceEvents(this.reading, now, { runMs: this.runMs(), utcMs: this.missionMs });
    this.reading = now;
    return events;
  }

  /** The station's functions as the operator's views show them. Null before the first reading. */
  get resources(): ResourceView[] | null { return this.reading; }

  /** The readings no longer say anything, for example while the station does nothing for the link. */
  forgetResources() { this.reading = null; }

  snapshot(): SiteSaved { return { station: this.station.snapshot(), random: this.random.snapshot() }; }
}
