import { bpskSymbolErrorRate } from '@klgs/link-coding';
import type { ScheduleMeta } from '@klgs/passes';
import { advance, frameChance, parseCraftState, seededRandom } from '@klgs/space-link';
import type { CraftRadio, CraftState, Direction, LinkGeometry, LinkState } from '@klgs/space-link';
import { ContactRecorder, S_BAND_LEO_STATION, StationSite } from '@klgs/station';
import type { GroundStation, GroundStationConfig, GroundStationOutput, LinkPrediction, ResourceEvent, ResourceView, SiteSaved } from '@klgs/station';
import type { LinkTruthView, RadioView } from '@klgs/mission/api';
import type { PredictedPass, ReceiveChainView, StationEquipmentView, StationTruthView } from '@klgs/station/types';
import { CODED_UPLINK_EBN0_DB, SitePath } from './sitePath';

export type LinkDirection = 'down' | 'up';

/** The link changes slowly, so one budget serves a burst of frames. */
const REUSE_MS = 100;
/** Information bits per channel symbol of the two codes: Reed-Solomon (255,223) down, BCH (63,56) up. */
const CODE_RATE = { down: 223 / 255, up: 56 / 64 } as const;

/** What a restarted server needs to go on with the same station. */
export type RadioSaved = SiteSaved;

/** The passes of the schedule, in UTC. */
const predictedPasses = ({ startIso, passes }: ScheduleMeta): PredictedPass[] => {
  const startMs = Date.parse(startIso);
  return passes.map((p) => ({ aosMs: startMs + p.aosS * 1000, losMs: startMs + p.losS * 1000, maxElevationDeg: p.maxElDeg }));
};

interface Now { craft: CraftState; geometry: LinkGeometry; link: LinkState; station: GroundStationOutput; up: Direction | null }

/**
 * The modeled radio link of one simulated craft: it joins the station's site and the path to the craft, and decides per
 * frame whether it arrives. The craft's true state comes from the simulator; the dish tracks where the ground's own
 * prediction puts the craft, so a wrong prediction costs signal.
 */
export class RadioLink {
  private readonly site: StationSite;
  private readonly path = new SitePath();
  private truth: { state: CraftState; at: number } | null = null;
  private cached: { at: number; now: Now | null } | null = null;
  private random: () => number;
  get station(): GroundStation { return this.site.station; }
  /** The station's own clock: mission time by which it points the dish. */
  get missionTimeMs() { return this.site.missionTimeMs; }
  /** Extra noise from outside the station model, in dB of lost Eb/N0. */
  private noiseDb = { down: 0, up: 0 };
  /** Gets each change of status of a station function. */
  onResource?: (event: ResourceEvent) => void;
  /** The craft uses coded frames, so symbols get lost and not whole packets. */
  framed = false;
  private counts = { down: { arrived: 0, lost: 0 }, up: { arrived: 0, lost: 0 } };

  /** `saved` puts the station back as it was. Time without a server does not count as running time of the equipment. */
  constructor(public craft: CraftRadio, seed: string, private meta: () => ScheduleMeta, private now: () => number, saved?: RadioSaved, private contacts = new ContactRecorder(), config: Readonly<GroundStationConfig> = S_BAND_LEO_STATION) {
    this.random = seededRandom(seed);
    this.site = new StationSite(seed, now, config, saved);
  }

  snapshot(): RadioSaved { return this.site.snapshot(); }

  /** A new connection: the craft sends its state again right after the hello. */
  connected(craft: CraftRadio) { this.craft = craft; this.truth = null; this.cached = null; this.site.changed(); }

  stateMessage(m: unknown): boolean {
    const state = parseCraftState(m);
    if (!state) return false;
    // The receiver meets a craft that was unknown until now in the next step.
    if (!this.truth) this.site.changed();
    this.site.clockJoined();
    this.truth = { state, at: this.now() }; this.cached = null;
    return true;
  }

  /** Null while the link is a cable: ENGINEERING mode, no state yet, or a schedule whose contacts are not real passes. */
  private current(): Now | null {
    const at = this.now();
    if (this.cached && at - this.cached.at < REUSE_MS && at >= this.cached.at) return this.cached.now;
    const now = this.join(at);
    this.cached = { at, now };
    return now;
  }

  /**
   * The margins the ground expects over the current pass of the schedule, or the next one. It knows the schedule, its own
   * orbit prediction, the published radio and its station in good order, and nothing of what really happens. Null on a
   * cable and after the last pass.
   */
  prediction(): LinkPrediction | null {
    if (!this.current()) return null;
    const meta = this.meta();
    const pass = predictedPasses(meta).find((p) => p.losMs > this.missionTimeMs);
    return pass ? this.path.prediction(this.station.config, this.craft, meta.station, pass, this.framed) : null;
  }

  private utcOfCraft(at: number): number {
    const { state, at: stated } = this.truth!;
    return advance(state, ((at - stated) / 1000) * state.rate).utcMs;
  }

  /** Joins the craft, the predicted orbit and the station for one moment. */
  private join(at: number): Now | null {
    const meta = this.meta(); const { downlink, uplink } = this.craft;
    const tuned = { uplinkHz: uplink.frequencyHz, downlinkHz: downlink.frequencyHz };
    if (!this.truth || this.truth.state.linkMode !== 'MISSION' || meta.generator !== 'ootk-live') {
      // The dish takes commands also here. It follows the ground's prediction, which needs no craft, where there is one.
      const orbit = meta.generator === 'ootk-live' ? this.path.orbit(meta.station) : null;
      this.site.update(at, this.truth ? this.utcOfCraft(at) : null, { ...tuned, predict: orbit && ((utcMs) => orbit.look(utcMs)), target: null });
      // On a cable the antenna and the receiver do nothing for the link. Before the first state it is not known which link it is.
      if (this.truth) this.site.forgetResources();
      return null;
    }
    const orbit = this.path.orbit(meta.station);
    const craft = advance(this.truth.state, ((at - this.truth.at) / 1000) * this.truth.state.rate);
    const path = this.path.at(this.craft, craft, meta.station);
    const station = this.site.update(at, craft.utcMs, { ...tuned, predict: (utcMs) => orbit.look(utcMs), target: path.target });
    const { down, up } = path.budgets(station, this.noiseDb);
    this.contacts.update({
      nowMs: craft.utcMs, runMs: this.site.runningMs, signal: station.hasSignal ? down : null, dishElevationDeg: station.dish.elDeg, passes: predictedPasses(meta),
    });
    for (const event of this.site.readResources()) this.onResource?.(event);
    return { craft, geometry: path.geometry, link: path.link, station: { ...station, downlink: down }, up };
  }

  /** The station's functions as the operator's views show them. Null on a cable and before the first reading. */
  resources(): ResourceView[] | null {
    this.current();
    return this.site.resources;
  }

  /** Brings the station up to now. */
  tick() { this.current(); }

  receiveChain(): ReceiveChainView {
    this.current();
    return this.station.receiveView();
  }

  equipment(): StationEquipmentView {
    this.current();
    return this.station.equipmentView();
  }

  stationTruth(): StationTruthView {
    this.current();
    return this.station.truthView();
  }

  /** Changes something at the station now, so the next frame meets the station as it is after the change. */
  operate<T>(change: (station: GroundStation) => T): T {
    this.current();
    const result = change(this.station);
    this.cached = null; this.site.changed();
    return result;
  }

  /** Whether a frame sent now in this direction arrives. Every call is one frame. */
  passes(direction: LinkDirection): boolean {
    const now = this.current();
    if (!now) return true;
    if (direction === 'up') this.contacts.frameSent();
    const arrived = this.random() < frameChance(direction === 'down' ? now.station.downlink : now.up);
    this.counts[direction][arrived ? 'arrived' : 'lost']++;
    return arrived;
  }

  /**
   * Simulation hook: extra noise at the receiver of one direction, as a loss of Eb/N0 in dB. It stays until it is set again,
   * and the operators see it only by its effects.
   */
  setNoise(direction: LinkDirection, db: number) {
    if (!Number.isFinite(db) || db < 0) throw new RangeError('extra noise is 0 dB or more');
    this.noiseDb[direction] = db;
    this.cached = null;
  }

  /** The chance that one channel symbol is wrong: null on a cable, 0.5 (nothing arrives) without a signal. */
  symbolErrorRate(direction: 'down' | 'up'): number | null {
    const now = this.current();
    if (!now) return null;
    const budget = direction === 'up' ? now.up : now.station.hasSignal ? now.station.downlink : null;
    return budget ? bpskSymbolErrorRate(budget.ebN0Db, CODE_RATE[direction]) : 0.5;
  }
  /** Counts a coded frame. Whether it arrived follows from its symbols. */
  count(direction: 'down' | 'up', arrived: boolean) {
    if (!this.current()) return;
    if (direction === 'up') this.contacts.frameSent();
    this.counts[direction][arrived ? 'arrived' : 'lost']++;
  }

  /** What the ground station itself can know. */
  view(): RadioView {
    const now = this.current(); const d = this.craft.downlink;
    const base = { frequencyHz: d.frequencyHz, bitRateBps: d.bitRateBps, requiredEbN0Db: d.requiredEbN0Db };
    const none = { carrierDbm: null, ebN0Db: null, marginDb: null, dopplerHz: null };
    if (!now) return { ...base, ...none, state: 'cable', dish: null };
    const { dish, downlink, hasSignal } = now.station;
    if (!hasSignal || !downlink) return { ...base, ...none, state: 'none', dish };
    const { carrierDbm, ebN0Db, marginDb } = downlink;
    // The receiver finds the rate from the signal, so without a signal the usual rate stands.
    return { ...base, bitRateBps: now.craft.downlinkBitRateBps ?? base.bitRateBps, state: marginDb >= 0 ? 'locked' : 'weak', dish, carrierDbm, ebN0Db, marginDb, dopplerHz: now.link.dopplerHz };
  }

  /** What really happens, for the instructor. */
  truthView(): LinkTruthView {
    const now = this.current();
    return {
      counts: structuredClone(this.counts),
      now: now && {
        transmitting: now.craft.transmitting, azDeg: now.geometry.azDeg, elDeg: now.geometry.elDeg, rangeKm: now.geometry.rangeKm,
        pointingErrorDeg: now.station.pointingErrorDeg!, antenna: now.link.antenna,
        downMarginDb: now.station.downlink?.marginDb ?? null, upMarginDb: now.up && (this.framed ? now.up.ebN0Db - CODED_UPLINK_EBN0_DB : now.up.marginDb),
      },
    };
  }
}
