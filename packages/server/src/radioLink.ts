import { bpskSymbolErrorRate } from '@klgs/link-coding';
import { FIRST_SITE_ID } from '@klgs/passes';
import type { ScheduleMeta } from '@klgs/passes';
import { advance, frameChance, parseCraftState, seededRandom } from '@klgs/space-link';
import type { CraftRadio, CraftState, Direction, LinkGeometry, LinkState } from '@klgs/space-link';
import { CONTACTS_KEPT, ContactRecorder, S_BAND_LEO_STATION, StationSite } from '@klgs/station';
import type { ContactRecorderSnapshot, GroundStation, GroundStationConfig, GroundStationOutput, LinkPrediction, ResourceEvent, ResourceView, SiteSaved } from '@klgs/station';
import type { LinkTruthView, RadioView, SiteView } from '@klgs/mission/api';
import type { ContactRecord, PredictedPass, ReceiveChainView, StationEquipmentView, StationTruthView } from '@klgs/station/types';
import { CODED_UPLINK_EBN0_DB, SitePath } from './sitePath';

export type LinkDirection = 'down' | 'up';

/** The link changes slowly, so one budget serves a burst of frames. */
const REUSE_MS = 100;
/** Information bits per channel symbol of the two codes: Reed-Solomon (255,223) down, BCH (63,56) up. */
const CODE_RATE = { down: 223 / 255, up: 56 / 64 } as const;

/** A site beside the first one. Its position and passes come from the entry of `meta().sites` with this id. */
export interface FurtherSite { id: string; config: Readonly<GroundStationConfig> }

/** What a restarted server needs to go on with the same stations. The first site's fields are at the top, as with one site. */
export type RadioSaved = SiteSaved & {
  /** id of the selected site, with several sites */
  selected?: string;
  sites?: Record<string, SiteSaved & { contacts: ContactRecorderSnapshot }>;
};

interface Place { station: ScheduleMeta['station']; passes: ScheduleMeta['passes'] }

/** The passes of one site, in UTC. */
const predictedPasses = ({ startIso }: ScheduleMeta, passes: ScheduleMeta['passes']): PredictedPass[] => {
  const startMs = Date.parse(startIso);
  return passes.map((p) => ({ aosMs: startMs + p.aosS * 1000, losMs: startMs + p.losS * 1000, maxElevationDeg: p.maxElDeg }));
};

interface Now { craft: CraftState; geometry: LinkGeometry; link: LinkState; station: GroundStationOutput; up: Direction | null }

/** The contacts of each site have their own range of numbers, so a number names one contact of one site. */
const CONTACT_RANGE = 1_000_000;

/** The contacts of all sites, newest first. With several sites each says which one it is. */
export function joinContacts(sites: readonly { id: string; contacts: ContactRecorder }[], max = CONTACTS_KEPT): ContactRecord[] {
  if (sites.length === 1) return sites[0]!.contacts.records(max);
  const startMs = (c: ContactRecord) => c.predicted?.aosMs ?? c.measured.aosMs ?? 0;
  return sites.flatMap((u) => u.contacts.records(max).map((c) => ({ ...c, site: u.id }))).sort((a, b) => startMs(b) - startMs(a)).slice(0, max);
}

/** One site with what is its own: equipment, path to the craft, contact record and the noise at its receiver. */
interface Unit { id: string; site: StationSite; path: SitePath; contacts: ContactRecorder; noiseDownDb: number }

/**
 * The modeled radio link of one simulated craft: it joins the ground sites and the paths to the craft, and decides per
 * frame whether it arrives. Every site follows the craft and receives; only the selected one transmits. The craft's true
 * state comes from the simulator; the dish tracks where the ground's own prediction puts the craft, so a wrong prediction
 * costs signal.
 */
export class RadioLink {
  /** The first site, then the further ones. */
  private readonly units: Unit[];
  private selection = 0;
  private truth: { state: CraftState; at: number } | null = null;
  private cached: { at: number; now: (Now | null)[] } | null = null;
  private random: () => number;
  private readonly firstId: string;
  /** The selected site, or the first one while the schedule has no position for the selected one. */
  private get index(): number { return this.selection && !this.place(this.selection) ? 0 : this.selection; }
  private get unit(): Unit { return this.units[this.index]!; }
  get station(): GroundStation { return this.unit.site.station; }
  /** The station's own clock: mission time by which it points the dish. */
  get missionTimeMs() { return this.unit.site.missionTimeMs; }
  /** The contacts of all sites, newest first. With several sites each says which one it is. */
  contacts(max = CONTACTS_KEPT): ContactRecord[] {
    return joinContacts(this.units, max);
  }
  /** The answer counts at every site that sent the command. */
  commandAnswered(commandId: number, isRejected: boolean) { for (const u of this.units) u.contacts.commandAnswered(commandId, isRejected); }

  /** The contact record of the selected site. */
  get contactRecorder(): ContactRecorder { return this.unit.contacts; }
  /** Extra noise at the craft's receiver from outside the model, in dB of lost Eb/N0: the same for whichever site transmits. */
  private upNoiseDb = 0;
  /** Gets each change of status of a station function; `site` names the site, except for the first one. */
  onResource?: (event: ResourceEvent & { site?: string }) => void;
  /** The craft uses coded frames, so symbols get lost and not whole packets. */
  framed = false;
  private counts = { down: { arrived: 0, lost: 0 }, up: { arrived: 0, lost: 0 } };

  /** `saved` puts the stations back as they were. Time without a server does not count as running time of the equipment. */
  constructor(public craft: CraftRadio, seed: string, private meta: () => ScheduleMeta, private now: () => number, saved?: RadioSaved, contacts = new ContactRecorder(), config: Readonly<GroundStationConfig> = S_BAND_LEO_STATION, further: readonly FurtherSite[] = []) {
    this.random = seededRandom(seed);
    this.firstId = meta().sites?.[0]?.id ?? FIRST_SITE_ID;
    this.units = [{ id: this.firstId, site: new StationSite(seed, now, config, saved), path: new SitePath(), contacts, noiseDownDb: 0 }];
    for (const { id, config: own } of further) {
      if (this.units.some((u) => u.id === id)) throw new RangeError(`two sites have the id ${id}`);
      const kept = saved?.sites?.[id];
      this.units.push({ id, site: new StationSite(`${seed} ${id}`, now, own, kept), path: new SitePath(), contacts: new ContactRecorder(kept?.contacts ?? { nextId: this.units.length * CONTACT_RANGE + 1, entries: [] }), noiseDownDb: 0 });
    }
    this.selection = Math.max(0, this.units.findIndex((u) => u.id === saved?.selected));
  }

  /** With one site the saved state has the form it always had. */
  snapshot(): RadioSaved {
    const [first, ...others] = this.units;
    const saved = first!.site.snapshot();
    if (!others.length) return saved;
    return { ...saved, selected: this.units[this.selection]!.id, sites: Object.fromEntries(others.map((u) => [u.id, { ...u.site.snapshot(), contacts: u.contacts.snapshot() }])) };
  }

  /** Where a site is and when it sees the craft. Null when the schedule does not name it. */
  private place(i: number): Place | null {
    const meta = this.meta();
    return i === 0 ? meta : meta.sites?.slice(1).find((s) => s.id === this.units[i]!.id) ?? null;
  }

  get selectedSite(): string { return this.unit.id; }

  /** Hands over to another site: from the next frame on it transmits, and the views and commands are about it. */
  selectSite(id: string) {
    const i = this.units.findIndex((u) => u.id === id);
    if (i < 0 || !this.place(i)) throw new RangeError(`unknown site ${id}`);
    this.selection = i;
  }

  /** A new connection: the craft sends its state again right after the hello. */
  connected(craft: CraftRadio) { this.craft = craft; this.truth = null; this.cached = null; for (const { site } of this.units) site.changed(); }

  stateMessage(m: unknown): boolean {
    const state = parseCraftState(m);
    if (!state) return false;
    // The receiver meets a craft that was unknown until now in the next step.
    for (const { site } of this.units) {
      if (!this.truth) site.changed();
      site.clockJoined();
    }
    this.truth = { state, at: this.now() }; this.cached = null;
    return true;
  }

  /** Every site as it is now. Null for one while its link is a cable: ENGINEERING mode, no state yet, or a schedule whose contacts are not real passes. */
  private all(): (Now | null)[] {
    const at = this.now();
    if (this.cached && at - this.cached.at < REUSE_MS && at >= this.cached.at) return this.cached.now;
    const now = this.units.map((_, i) => this.join(i, at));
    this.cached = { at, now };
    return now;
  }

  /** The selected site now. */
  private current(): Now | null { return this.all()[this.index]!; }

  /**
   * The margins the ground expects over the current pass of the selected site, or its next one. It knows the schedule, its
   * own orbit prediction, the published radio and its station in good order, and nothing of what really happens. Null on a
   * cable and after the last pass.
   */
  prediction(): LinkPrediction | null {
    if (!this.current()) return null;
    const meta = this.meta(); const { station, passes } = this.place(this.index)!;
    const pass = predictedPasses(meta, passes).find((p) => p.losMs > this.missionTimeMs);
    return pass ? this.unit.path.prediction(this.station.config, this.craft, station, pass, this.framed) : null;
  }

  private utcOfCraft(at: number): number {
    const { state, at: stated } = this.truth!;
    return advance(state, ((at - stated) / 1000) * state.rate).utcMs;
  }

  /** Joins the craft, the predicted orbit and one station for one moment. */
  private join(i: number, at: number): Now | null {
    const unit = this.units[i]!; const { site } = unit;
    const meta = this.meta(); const place = this.place(i); const { downlink, uplink } = this.craft;
    const tuned = { uplinkHz: uplink.frequencyHz, downlinkHz: downlink.frequencyHz };
    if (!place || !this.truth || this.truth.state.linkMode !== 'MISSION' || meta.generator !== 'ootk-live') {
      // The dish takes commands also here. It follows the ground's prediction, which needs no craft, where there is one.
      const orbit = place && meta.generator === 'ootk-live' ? unit.path.orbit(place.station) : null;
      site.update(at, this.truth ? this.utcOfCraft(at) : null, { ...tuned, predict: orbit && ((utcMs) => orbit.look(utcMs)), target: null });
      // On a cable the antenna and the receiver do nothing for the link. Before the first state it is not known which link it is.
      if (this.truth) site.forgetResources();
      return null;
    }
    const orbit = unit.path.orbit(place.station);
    const craft = advance(this.truth.state, ((at - this.truth.at) / 1000) * this.truth.state.rate);
    const path = unit.path.at(this.craft, craft, place.station);
    const station = site.update(at, craft.utcMs, { ...tuned, predict: (utcMs) => orbit.look(utcMs), target: path.target });
    const { down, up } = path.budgets(station, { down: unit.noiseDownDb, up: this.upNoiseDb });
    unit.contacts.update({
      nowMs: craft.utcMs, runMs: site.runningMs, signal: station.hasSignal ? down : null, dishElevationDeg: station.dish.elDeg, passes: predictedPasses(meta, place.passes),
    });
    for (const event of site.readResources()) this.onResource?.(i ? { ...event, site: unit.id } : event);
    return { craft, geometry: path.geometry, link: path.link, station: { ...station, downlink: down }, up };
  }

  /** The station's functions as the operator's views show them. Null on a cable and before the first reading. */
  resources(): ResourceView[] | null {
    this.current();
    return this.unit.site.resources;
  }

  /** Brings every station up to now. */
  tick() { this.all(); }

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
    this.cached = null; this.unit.site.changed();
    return result;
  }

  /** Whether a frame sent now in this direction arrives. Every call is one frame. */
  passes(direction: LinkDirection): boolean {
    const now = this.current();
    let chance: number;
    if (direction === 'up') {
      if (!now) return true;
      this.unit.contacts.frameSent();
      chance = frameChance(now.up);
    } else {
      const chances = this.all().flatMap((n) => (n ? [frameChance(n.station.downlink)] : []));
      if (!chances.length) return true;
      // The noise of the sites is independent, so a frame is lost only when every site loses it. One draw; one site as it is.
      chance = chances.length === 1 ? chances[0]! : 1 - chances.reduce((lost, p) => lost * (1 - p), 1);
    }
    const arrived = this.random() < chance;
    this.counts[direction][arrived ? 'arrived' : 'lost']++;
    return arrived;
  }

  /**
   * Simulation hook: extra noise at one receiver, as a loss of Eb/N0 in dB. It stays until it is set again, and the operators
   * see it only by its effects. `down` is local noise at the receiver of one site, else of the
   * selected one; `up` is noise at the spacecraft.
   */
  setNoise(direction: LinkDirection, db: number, site = this.selectedSite) {
    if (!Number.isFinite(db) || db < 0) throw new RangeError('extra noise is 0 dB or more');
    if (direction === 'up') this.upNoiseDb = db;
    else {
      const unit = this.units.find((u) => u.id === site);
      if (!unit) throw new RangeError(`unknown site ${site}`);
      unit.noiseDownDb = db;
    }
    this.cached = null;
  }

  private symbolErrors(budget: Direction | GroundStationOutput['downlink'], direction: LinkDirection): number {
    return budget ? bpskSymbolErrorRate(budget.ebN0Db, CODE_RATE[direction]) : 0.5;
  }

  /** The chance that one channel symbol is wrong: null on a cable, 0.5 (nothing arrives) without a signal. */
  symbolErrorRate(direction: 'down' | 'up'): number | null {
    const now = this.current();
    if (direction === 'up') return now && this.symbolErrors(now.up, 'up');
    // The best site's. This ignores the small gain of combining what several sites receive.
    const rates = this.all().flatMap((n) => (n ? [this.symbolErrors(n.station.hasSignal ? n.station.downlink : null, 'down')] : []));
    return rates.length ? Math.min(...rates) : null;
  }

  /** Counts a coded frame. Whether it arrived follows from its symbols. */
  count(direction: 'down' | 'up', arrived: boolean) {
    const sites = direction === 'up' ? [this.current()] : this.all();
    if (!sites.some(Boolean)) return;
    if (direction === 'up') this.unit.contacts.frameSent();
    this.counts[direction][arrived ? 'arrived' : 'lost']++;
  }

  /**
   * Records a received frame in one contact record only, as the ground keeps one copy: that of the selected site if it has
   * a signal, else of the site that receives best. `lost` as in `ContactRecorder.frameReceived`.
   */
  frameReceived(stream: number, lost: number) {
    const margins = this.all().map((n) => (n?.station.hasSignal ? n.station.downlink?.marginDb ?? null : null));
    const best = margins[this.index] !== null ? this.index
      : margins.reduce<number>((found, m, i) => (m !== null && (margins[found] === null || m > margins[found]!) ? i : found), this.index);
    this.units[best]!.contacts.frameReceived(stream, lost);
  }

  /** What the ground station itself can know. */
  view(): RadioView { return this.radioView(this.current()); }

  /** Every site as the ground can know it. */
  siteViews(): SiteView[] {
    const all = this.all(); const meta = this.meta(); const selected = this.index;
    return this.units.flatMap((unit, i): SiteView[] => {
      const place = this.place(i);
      // A site that the schedule does not name has no place, so there is nothing to say about it.
      if (!place && i) return [];
      const { state, marginDb, dish } = this.radioView(all[i]!);
      const pass = place && predictedPasses(meta, place.passes).find((p) => p.losMs > unit.site.missionTimeMs);
      return [{
        id: unit.id, name: place!.station.name, radiates: i === selected, state, marginDb, dish,
        pass: pass ? { aosMs: pass.aosMs, losMs: pass.losMs, maxElevationDeg: pass.maxElevationDeg } : null,
      }];
    });
  }

  /**
   * Whether the ground can expect an answer from the craft: the selected site has a signal or a cable, or another site has a
   * signal while the craft is in a pass of the selected one and its amplifier gives power.
   */
  get isTwoWay(): boolean {
    const isUp = (state: RadioView['state']) => state === 'locked' || state === 'cable';
    if (isUp(this.view().state)) return true;
    const views = this.siteViews(); const { pass } = views.find((v) => v.radiates) ?? {};
    return !!pass && this.equipment().transmit.amplifier.outputDbm !== null && this.missionTimeMs >= pass.aosMs && views.some((v) => isUp(v.state));
  }

  private radioView(now: Now | null): RadioView {
    const d = this.craft.downlink;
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
