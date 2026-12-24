import { fnv1a, randomStreams } from '@klgs/equipment';
import type { RandomStreams } from '@klgs/equipment';
import { KLSAT_TLE, OrbitModel } from '@klgs/passes';
import type { ScheduleMeta } from '@klgs/passes';
import { bpskSymbolErrorRate } from '@klgs/link-coding';
import { DEFAULT_GROUND_RADIO, KLSAT_NADIR, advance, directionBudget, frameChance, geometry, linkState, nadirLook, parseCraftState, seededRandom } from '@klgs/space-link';
import type { CraftRadio, CraftState, Direction, LinkGeometry, LinkState } from '@klgs/space-link';
import { ContactRecorder, GroundStation, S_BAND_LEO_STATION, STEPS_PER_SECOND, linkPredictor, observeStation, predictPass, readResources, resourceEvents } from '@klgs/station';
import type { GroundStationConfig, GroundStationOutput, GroundStationSnapshot, LinkPrediction, ResourceEvent, ResourceView } from '@klgs/station';
import type { LinkTruthView, RadioView } from '@klgs/mission/api';
import type { PredictedPass, ReceiveChainView, StationEquipmentView, StationTruthView } from '@klgs/station/types';
import { wattsToDbw } from 'rftk';

export type LinkDirection = 'down' | 'up';

/** The link changes slowly, so one budget serves a burst of frames. */
const REUSE_MS = 100;
/** The craft's receiver finds an uplink this far off its frequency. Assumed: no craft declares it. It follows Doppler itself. */
const UPLINK_ACQUIRE_HZ = 100e3;

/** Information bits per channel symbol of the two codes: Reed-Solomon (255,223) down, BCH (63,56) up. */
const CODE_RATE = { down: 223 / 255, up: 56 / 64 } as const;
/** Eb/N0 at which a command frame nearly always arrives, the reference of the uplink margin with coded frames. */
const CODED_UPLINK_EBN0_DB = 8.5;
/** Spacing of the predicted points of a pass, s. */
const PREDICTION_STEP_S = 10;

/** What a restarted server needs to go on with the same station. */
export interface RadioSaved { station: GroundStationSnapshot; random: ReturnType<RandomStreams['snapshot']> }

/** The passes of the schedule, in UTC. */
const predictedPasses = ({ startIso, passes }: ScheduleMeta): PredictedPass[] => {
  const startMs = Date.parse(startIso);
  return passes.map((p) => ({ aosMs: startMs + p.aosS * 1000, losMs: startMs + p.losS * 1000, maxElevationDeg: p.maxElDeg }));
};

const lessBy = <T extends { ebN0Db: number; marginDb: number }>(d: T, db: number): T => (db ? { ...d, ebN0Db: d.ebN0Db - db, marginDb: d.marginDb - db } : d);

interface Now { craft: CraftState; geometry: LinkGeometry; link: LinkState; station: GroundStationOutput; up: Direction | null }

/**
 * The modeled radio path of one simulated craft: it decides per frame whether it arrives. The craft's true state comes from
 * the simulator; the dish tracks where the ground's own prediction puts the craft, so a wrong prediction costs signal.
 */
export class RadioLink {
  readonly station: GroundStation;
  private truth: { state: CraftState; at: number } | null = null;
  private cached: { at: number; now: Now | null } | null = null;
  private model: { key: string; orbit: OrbitModel } | null = null;
  private predictionMade: { key: string; prediction: LinkPrediction } | null = null;
  private random: () => number;
  private readonly stationRandom: RandomStreams;
  private readonly runMs: () => number;
  /** UTC of the craft, which the dish follows. */
  private missionMs: number;
  /** Server time of that UTC: on a cable without a state the station's clock goes on from there. */
  private missionAt: number;
  /** The station's own clock: mission time by which it points the dish. */
  get missionTimeMs() { return this.missionMs; }
  /** Extra noise from outside the station model, in dB of lost Eb/N0. */
  private noiseDb = { down: 0, up: 0 };
  /** The statuses after the last step. Not saved, so the first step after a start or a restore gives no event. */
  private reading: ResourceView[] | null = null;
  /** Gets each change of status of a station function. */
  onResource?: (event: ResourceEvent) => void;
  /** The craft uses coded frames, so symbols get lost and not whole packets. */
  framed = false;
  /** The step in which something last changed from outside. The station has met the change only after a later one. */
  private changedStep = 0;
  private counts = { down: { arrived: 0, lost: 0 }, up: { arrived: 0, lost: 0 } };

  /** Restored, and no craft has given its time yet. */
  private isRestored = false;

  /** `saved` puts the station back as it was. Time without a server does not count as running time of the equipment. */
  constructor(public craft: CraftRadio, seed: string, private meta: () => ScheduleMeta, private now: () => number, saved?: RadioSaved, private contacts = new ContactRecorder(), config: Readonly<GroundStationConfig> = S_BAND_LEO_STATION) {
    this.random = seededRandom(seed); this.stationRandom = randomStreams(fnv1a(seed));
    this.missionMs = this.missionAt = now(); const startMs = now() - (saved?.station.runMs ?? 0);
    this.runMs = () => this.now() - startMs;
    this.station = new GroundStation({ clock: { runMs: this.runMs, nowMs: () => this.missionMs }, random: this.stationRandom }, config, saved?.station);
    // After the devices: some draw a number when they are made.
    if (saved) this.stationRandom.restore(saved.random);
    this.isRestored = saved !== undefined;
    this.changedStep = this.step();
  }

  /** The step of the station's equipment that is due now. */
  private step(): number { return Math.floor((this.runMs() * STEPS_PER_SECOND) / 1000); }

  snapshot(): RadioSaved { return { station: this.station.snapshot(), random: this.stationRandom.snapshot() }; }

  /** A new connection: the craft sends its state again right after the hello. */
  connected(craft: CraftRadio) { this.craft = craft; this.truth = null; this.cached = null; this.changedStep = this.step(); }

  stateMessage(m: unknown): boolean {
    const state = parseCraftState(m);
    if (!state) return false;
    // The receiver meets a craft that was unknown until now in the next step.
    if (!this.truth) this.changedStep = this.step();
    // Until now a restored station ran on the server's clock, which can be far from the time of the craft.
    if (this.isRestored) this.station.clockChanged();
    this.isRestored = false;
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

  /** The ground's own prediction for this station. */
  private predicted(station: ScheduleMeta['station']): OrbitModel {
    const key = JSON.stringify(station);
    if (this.model?.key !== key) this.model = { key, orbit: new OrbitModel(KLSAT_TLE, station) };
    return this.model.orbit;
  }

  /**
   * The margins the ground expects over the current pass of the schedule, or the next one. It knows the schedule, its own
   * orbit prediction, the published radio and its station in good order, and nothing of what really happens. Null on a
   * cable and after the last pass.
   */
  prediction(): LinkPrediction | null {
    if (!this.current()) return null;
    const meta = this.meta();
    const pass = predictedPasses(meta).find((p) => p.losMs > this.missionMs);
    if (!pass) return null;
    const key = JSON.stringify([meta.station, pass, this.craft, this.framed]);
    if (this.predictionMade?.key !== key) {
      const { sat } = this.predicted(meta.station);
      const at = linkPredictor(this.station.config, this.craft, (utcMs) => {
        const { position, velocity } = sat.eci(new Date(utcMs))!;
        return nadirLook(this.craft, meta.station, { utcMs, rKm: [position.x, position.y, position.z], vKmS: [velocity.x, velocity.y, velocity.z] });
      });
      let points = predictPass(at, pass, PREDICTION_STEP_S);
      // With coded frames the uplink has another reference, the same as the instructor's view uses.
      const shiftDb = this.framed ? this.craft.uplink.requiredEbN0Db - CODED_UPLINK_EBN0_DB : 0;
      points = points.map((p) => ({ ...p, upMarginDb: p.upMarginDb === null ? null : p.upMarginDb + shiftDb }));
      this.predictionMade = { key, prediction: { assumption: { pointing: 'nadir', ...structuredClone(KLSAT_NADIR) }, pass, stepS: PREDICTION_STEP_S, bitRateBps: this.craft.downlink.bitRateBps, points } };
    }
    return this.predictionMade.prediction;
  }

  private utcOfCraft(at: number): number {
    const { state, at: stated } = this.truth!;
    return advance(state, ((at - stated) / 1000) * state.rate).utcMs;
  }

  /** Joins the craft, the predicted orbit and the station for one moment. */
  private join(at: number): Now | null {
    const meta = this.meta(); const { downlink, uplink, lineLossDb } = this.craft;
    const tuned = { uplinkHz: uplink.frequencyHz, downlinkHz: downlink.frequencyHz };
    if (!this.truth || this.truth.state.linkMode !== 'MISSION' || meta.generator !== 'ootk-live') {
      // The dish takes commands also here. It follows the ground's prediction, which needs no craft, where there is one.
      this.missionMs = this.truth ? this.utcOfCraft(at) : this.missionMs + (at - this.missionAt);
      this.missionAt = at;
      const orbit = meta.generator === 'ootk-live' ? this.predicted(meta.station) : null;
      this.station.update({ ...tuned, predict: orbit && ((utcMs) => orbit.look(utcMs)), target: null });
      // On a cable the antenna and the receiver do nothing for the link. Before the first state it is not known which link it is.
      if (this.truth) this.reading = null;
      return null;
    }
    const orbit = this.predicted(meta.station);
    const craft = advance(this.truth.state, ((at - this.truth.at) / 1000) * this.truth.state.rate);
    this.missionMs = craft.utcMs; this.missionAt = at;
    const g = geometry(craft, meta.station);
    // Visibility, the craft's antenna and the Doppler shift; its two budgets for a plain dish are not used.
    const link = linkState(this.craft, DEFAULT_GROUND_RADIO, g, g);
    const craftGainDb = link.antenna.gainDbi - lineLossDb;
    const station = this.station.update({
      ...tuned, predict: (utcMs) => orbit.look(utcMs),
      target: {
        direction: { azDeg: g.azDeg, elDeg: g.elDeg }, rangeKm: g.rangeKm, dopplerFactor: g.dopplerFactor, isTransmitting: craft.transmitting,
        downlink: { ...downlink, bitRateBps: craft.downlinkBitRateBps ?? downlink.bitRateBps, eirpDbm: wattsToDbw(downlink.powerW) + 30 + craftGainDb },
      },
    });
    const isHeard = station.uplink !== null && Math.abs(station.uplink.frequencyHz - uplink.frequencyHz) <= UPLINK_ACQUIRE_HZ;
    const clean = isHeard ? directionBudget(station.uplink!.isotropicPowerDbm - 30 + craftGainDb, uplink.systemTemperatureK, uplink) : null;
    const up = clean && lessBy(clean, this.noiseDb.up);
    const reading = station.downlink && lessBy(station.downlink, this.noiseDb.down);
    this.contacts.update({
      nowMs: craft.utcMs, runMs: this.runMs(), signal: station.hasSignal ? reading : null, dishElevationDeg: station.dish.elDeg, passes: predictedPasses(meta),
    });
    this.compare(craft.utcMs);
    return { craft, geometry: g, link, station: { ...station, downlink: reading }, up };
  }

  /**
   * `runMs` is the running time of the station's equipment, which goes on over a restart. `utcMs` is the craft's clock.
   * A switch shows its new position before the equipment has run with it. Such a mix reads like a failure, so it is not read.
   */
  private compare(utcMs: number) {
    if (this.step() <= this.changedStep) return;
    const now = readResources(observeStation(this.station));
    const events = resourceEvents(this.reading, now, { runMs: this.runMs(), utcMs });
    this.reading = now;
    for (const event of events) this.onResource?.(event);
  }

  /** The station's functions as the operator's views show them. Null on a cable and before the first reading. */
  resources(): ResourceView[] | null {
    this.current();
    return this.reading;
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
    this.cached = null; this.changedStep = this.step();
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
