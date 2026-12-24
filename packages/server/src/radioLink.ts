import { bpskSymbolErrorRate } from '@klgs/link-coding';
import { FIRST_SITE_ID } from '@klgs/passes';
import type { ScheduleMeta } from '@klgs/passes';
import { advance, frameChance, parseCraftState, seededRandom } from '@klgs/space-link';
import type { CraftRadio, CraftState, Direction, LinkGeometry, LinkState, Relay } from '@klgs/space-link';
import { CONTACTS_KEPT, ContactRecorder, S_BAND_LEO_STATION } from '@klgs/station';
import type { ContactRecorderSnapshot, GroundStation, GroundStationConfig, GroundStationOutput, LinkPrediction, ResourceEvent, ResourceView, SiteSaved } from '@klgs/station';
import type { CraftEquipment, LinkTruthView, RadioView, RelayView, SiteView } from '@klgs/mission/api';
import type { ContactRecord, PredictedPass, ReceiveChainView, StationEquipmentView, StationTruthView } from '@klgs/station/types';
import { GroundSites } from './groundSites';
import type { GroundSiteState } from './groundSites';
import { CODED_UPLINK_EBN0_DB, SitePath } from './sitePath';
import { RelayPath } from './relayPath';
import { TM_FRAME_LENGTH } from './spaceLink';

export type LinkDirection = 'down' | 'up';

/** The link changes slowly, so one budget serves a burst of frames. */
const REUSE_MS = 100;
/** The usual timers allow for frames up to this long. */
const SLOW_FRAME_MS = 250;
/** On a slow downlink: the frames until the first piece of a picture comes, those for each piece, and the longest allowance. */
const FIRST_PIECE_FRAMES = 12, PIECE_FRAMES = 4, PIECE_OCTETS = 1024, PICTURE_DELAY_LIMIT_MS = 300_000;
/** Information bits per channel symbol of the two codes: Reed-Solomon (255,223) down, BCH (63,56) up. */
const CODE_RATE = { down: 223 / 255, up: 56 / 64 } as const;

/** A site beside the first one. Its position and passes come from the entry of `meta().sites` with this id. */
export interface FurtherSite { id: string; config: Readonly<GroundStationConfig> }

/** What a restarted server needs to go on with the same stations. The first site's fields are at the top, as with one site. */
export type RadioSaved = SiteSaved & {
  /** id of the selected site, with several sites */
  selected?: string;
  /** id of the relay spacecraft in use */
  relay?: string;
  sites?: Record<string, SiteSaved & { contacts: ContactRecorderSnapshot }>;
};

interface Place { station: ScheduleMeta['station']; passes: ScheduleMeta['passes'] }

/** The passes of one site, in UTC. */
const predictedPasses = ({ startIso }: ScheduleMeta, passes: ScheduleMeta['passes']): PredictedPass[] => {
  const startMs = Date.parse(startIso);
  return passes.map((p) => ({ aosMs: startMs + p.aosS * 1000, losMs: startMs + p.losS * 1000, maxElevationDeg: p.maxElDeg }));
};

/** `dish` is null while the station has not made a step. */
type StationNow = Omit<GroundStationOutput, 'dish'> & { dish: GroundStationOutput['dish'] | null };
interface Now { craft: CraftState; geometry: LinkGeometry; link: LinkState; station: StationNow; up: Direction | null }

/** The sites that this craft shares with others, and what the ground knows of it that they do not. */
export interface SharedSites {
  sites: GroundSites;
  /** Name of this craft in the assignments. */
  craft: string;
  /** The orbit in which the ground expects it. */
  tle?: () => [string, string];
}

/** The contacts of each site have their own range of numbers, so a number names one contact of one site. */
const CONTACT_RANGE = 1_000_000;

/** The contacts of all sites, newest first. With several sites each says which one it is. */
export function joinContacts(sites: readonly { id: string; contacts: ContactRecorder }[], max = CONTACTS_KEPT): ContactRecord[] {
  if (sites.length === 1) return sites[0]!.contacts.records(max);
  const startMs = (c: ContactRecord) => c.predicted?.aosMs ?? c.measured.aosMs ?? 0;
  return sites.flatMap((u) => u.contacts.records(max).map((c) => ({ ...c, site: u.id }))).sort((a, b) => startMs(b) - startMs(a)).slice(0, max);
}

/** One site as this craft uses it: the shared equipment, the path to the craft, its contact record and the noise at the receiver. */
interface Unit { id: string; shared: GroundSiteState; path: SitePath; contacts: ContactRecorder; noiseDownDb: number }

/**
 * The modeled radio link of one simulated craft: it joins the ground sites and the paths to the craft, and decides per
 * frame whether it arrives. Every site whose dish follows the craft receives; only the selected one transmits, and only if
 * its dish follows the craft too. The craft's true
 * state comes from the simulator; the dish tracks where the ground's own prediction puts the craft, so a wrong prediction
 * costs signal.
 */
export class RadioLink {
  /** The first site, then the further ones. */
  private readonly units: Unit[];
  private selection = 0;
  private readonly relays: RelayPath[];
  /** The relay spacecraft in use. The sites go on receiving, and none of them transmits to this craft. */
  private relay: RelayPath | null = null;
  private truth: { state: CraftState; at: number } | null = null;
  private cached: { at: number; version: number; now: (Now | null)[] } | null = null;
  private random: () => number;
  private readonly firstId: string;
  /** The selected site, or the first one while the schedule has no position for the selected one. */
  private get index(): number { return this.selection && !this.place(this.selection) ? 0 : this.selection; }
  private get unit(): Unit { return this.units[this.index]!; }
  get station(): GroundStation { return this.unit.shared.site.station; }
  private readonly sites: GroundSites;
  private readonly name: string;
  /** Mission time of this craft: the clock by which the station points the dish while it follows the craft. */
  get missionTimeMs() { return this.timeAt(this.index); }
  private timeAt(i: number): number { return this.holds(i) || !this.truth ? this.units[i]!.shared.site.missionTimeMs : this.utcOfCraft(this.now()); }
  /** The dish of this site follows this craft. */
  private holds(i: number): boolean { return this.sites.follows(i) === this.name; }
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
  constructor(public craft: CraftRadio, seed: string, private meta: () => ScheduleMeta, private now: () => number, saved?: RadioSaved, contacts = new ContactRecorder(), config: Readonly<GroundStationConfig> = S_BAND_LEO_STATION, further: readonly FurtherSite[] = [], shared?: SharedSites, relays: readonly Relay[] = []) {
    this.random = seededRandom(seed);
    this.firstId = meta().sites?.[0]?.id ?? FIRST_SITE_ID;
    this.sites = shared?.sites ?? new GroundSites(seed, now, [{ id: this.firstId, config }, ...further], saved);
    this.name = shared?.craft ?? 'craft';
    this.units = this.sites.all.map((site, i) => ({
      id: site.id, shared: site, path: new SitePath(shared?.tle), noiseDownDb: 0,
      contacts: i ? new ContactRecorder(saved?.sites?.[site.id]?.contacts ?? { nextId: i * CONTACT_RANGE + 1, entries: [] }) : contacts,
    }));
    this.selection = Math.max(0, this.units.findIndex((u) => u.id === saved?.selected));
    this.sites.join(this.name);
    this.relays = relays.map((r) => new RelayPath(r));
    this.relay = this.relays.find((r) => r.relay.id === saved?.relay) ?? null;
  }

  /** The craft has no modeled link any more. Its dishes go to one that waits. */
  close() { this.sites.leave(this.name); }

  /** With one site the saved state has the form it always had. */
  snapshot(): RadioSaved {
    const { sites, ...first } = this.sites.snapshot();
    const relay = this.relay ? { relay: this.relay.relay.id } : {};
    if (!sites) return { ...first, ...relay };
    return { ...first, ...relay, selected: this.units[this.selection]!.id, sites: Object.fromEntries(this.units.slice(1).map((u) => [u.id, { ...sites[u.id]!, contacts: u.contacts.snapshot() }])) };
  }

  /** The dish of a site follows this craft from now on. Another one that it followed waits. */
  assignSite(id: string) {
    this.bringUpToDate(this.units.findIndex((u) => u.id === id));
    this.sites.assign(id, this.name);
  }

  /** Set by the host: brings the link of another craft up to now, which steps the sites that follow that one. */
  updateOther?: (craft: string) => void;
  private bringUpToDate(i: number) {
    const craft = i < 0 ? null : this.sites.follows(i);
    if (craft === this.name) this.current();
    else if (craft) this.updateOther?.(craft);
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

  /** Sends and receives through a relay spacecraft from the next frame on, or with null through the selected site again. */
  selectRelay(id: string | null) {
    const relay = this.relays.find((r) => r.relay.id === id) ?? null;
    if (id !== null && !relay) throw new RangeError(`unknown relay ${id}`);
    this.relay = relay;
  }

  /** The craft now and the path to it over the relay in use. Null without a relay in use and on a cable. */
  private relayed() {
    const craft = this.relay && this.current()?.craft;
    return craft ? { craft, ...this.relay!.at(this.craft, craft, { down: 0, up: this.upNoiseDb }) } : null;
  }

  /** The signal takes the radio path, not a cable. The ground knows its own connection, also while it hears nothing. */
  get isOnRadio(): boolean { return this.current() !== null; }

  /** How long a frame that leaves now is on its way, in ms of the clock of the session. Only the long way over a relay counts. */
  get delayMs(): number { const r = this.relayed(); return r ? r.delayMs / Math.max(1, r.craft.rate) : 0; }

  /**
   * What an answer takes beyond the usual time, in ms of the clock of the session: the way there and back, and on a slow
   * downlink the frame in progress and the one with the answer. The radio sends at its bit rate in real seconds at any mission rate.
   */
  get answerDelayMs(): number { return 2 * this.delayMs + 2 * this.slowFrameMs; }

  /** The time of one frame on a downlink that is slower than the usual answer times allow for; 0 on a faster one and on a cable. */
  private get slowFrameMs(): number {
    const craft = this.current()?.craft; if (!craft) return 0;
    const frameMs = (TM_FRAME_LENGTH * 8000) / (craft.downlinkBitRateBps ?? this.craft.downlink.bitRateBps);
    return frameMs > SLOW_FRAME_MS ? frameMs : 0;
  }

  /**
   * What the craft may take beyond the usual time to send `octets` of a picture. On a slow downlink a piece waits for live
   * telemetry and takes turns with recorded telemetry.
   */
  pictureDelayMs(octets: number): number {
    return this.answerDelayMs + Math.min(PICTURE_DELAY_LIMIT_MS, this.slowFrameMs * (FIRST_PIECE_FRAMES + PIECE_FRAMES * Math.ceil(octets / PIECE_OCTETS)));
  }

  /**
   * Every relay spacecraft as the ground can know it. Empty on a cable. `setting`: the downlink rate that the craft
   * last reported, which the prediction uses until a signal gives the rate itself.
   */
  relayViews(setting: CraftEquipment['downlinkRate'] = null): RelayView[] {
    if (!this.relays.length || !this.current()) return [];
    const place = this.place(0); if (!place) return [];
    const { sat } = this.units[0]!.path.orbit(place.station), utcMs = this.missionTimeMs, now = this.relayed();
    const { bitRateBps: usual, lowBitRateBps, relayBitRateBps } = this.craft.downlink, reported = setting === 'LOW' ? lowBitRateBps : setting === 'RELAY' ? relayBitRateBps : undefined;
    return this.relays.map((path) => {
      const inUse = path === this.relay, received = inUse ? now?.down ?? null : null;
      const bitRateBps = received ? now!.craft.downlinkBitRateBps ?? usual : reported ?? usual;
      return {
        id: path.relay.id, name: path.relay.name, inUse, ...path.expected(this.craft, sat, utcMs, bitRateBps, this.framed),
        state: !received ? 'none' : received.marginDb >= 0 ? 'locked' : 'weak', ebN0Db: received?.ebN0Db ?? null, marginDb: received?.marginDb ?? null,
      };
    });
  }

  /** A new connection: the craft sends its state again right after the hello. */
  connected(craft: CraftRadio) { this.craft = craft; this.truth = null; this.cached = null; this.units.forEach(({ shared }, i) => { if (this.holds(i)) shared.site.changed(); }); }

  stateMessage(m: unknown): boolean {
    const state = parseCraftState(m);
    if (!state) return false;
    // The receiver meets a craft that was unknown until now in the next step.
    this.units.forEach(({ shared: { site } }, i) => {
      if (!this.holds(i)) return;
      if (!this.truth) site.changed();
      site.clockJoined();
    });
    this.truth = { state, at: this.now() }; this.cached = null;
    return true;
  }

  /** Every site as it is now. Null for one while its link is a cable: ENGINEERING mode, no state yet, or a schedule whose contacts are not real passes. */
  private all(): (Now | null)[] {
    const at = this.now();
    const { version } = this.sites;
    if (this.cached && this.cached.version === version && at - this.cached.at < REUSE_MS && at >= this.cached.at) return this.cached.now;
    const now = this.units.map((_, i) => this.join(i, at));
    this.cached = { at, version, now };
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
    const unit = this.units[i]!; const { shared } = unit, { site } = shared; const isMine = this.holds(i);
    const meta = this.meta(); const place = this.place(i); const { downlink, uplink } = this.craft;
    const tuned = { uplinkHz: uplink.frequencyHz, downlinkHz: downlink.frequencyHz };
    if (!place || !this.truth || this.truth.state.linkMode !== 'MISSION' || meta.generator !== 'ootk-live') {
      if (!isMine) return null;
      // The dish takes commands also here. It follows the ground's prediction, which needs no craft, where there is one.
      const orbit = place && meta.generator === 'ootk-live' ? unit.path.orbit(place.station) : null;
      shared.last = site.update(at, this.truth ? this.utcOfCraft(at) : null, { ...tuned, predict: orbit && ((utcMs) => orbit.look(utcMs)), target: null });
      // On a cable the antenna and the receiver do nothing for the link. Before the first state it is not known which link it is.
      if (this.truth) site.forgetResources();
      return null;
    }
    const orbit = unit.path.orbit(place.station);
    const craft = advance(this.truth.state, ((at - this.truth.at) / 1000) * this.truth.state.rate);
    const path = unit.path.at(this.craft, craft, place.station);
    if (!isMine) {
      const { geometry, link } = path;
      // No pass begins here in the record of a site that does not follow the craft, but one that is open comes to its end.
      if (unit.contacts.records(1)[0]?.open) {
        unit.contacts.update({ nowMs: craft.utcMs, runMs: site.runningMs, signal: null, dishElevationDeg: shared.last?.dish.elDeg ?? 0, passes: predictedPasses(meta, place.passes) });
      }
      return { craft, geometry, link, station: { dish: shared.last?.dish ?? null, pointingErrorDeg: null, downlink: null, hasSignal: false, uplink: null }, up: null };
    }
    const station = shared.last = site.update(at, craft.utcMs, { ...tuned, predict: (utcMs) => orbit.look(utcMs), target: path.target });
    const { down, up } = path.budgets(station, { down: unit.noiseDownDb, up: this.upNoiseDb });
    unit.contacts.update({
      nowMs: craft.utcMs, runMs: site.runningMs, signal: station.hasSignal ? down : null, dishElevationDeg: station.dish.elDeg, passes: predictedPasses(meta, place.passes),
    });
    for (const event of site.readResources()) this.onResource?.(i ? { ...event, site: unit.id } : event);
    return { craft, geometry: path.geometry, link: path.link, station: { ...station, downlink: down }, up };
  }

  /** The station's functions as the operator's views show them. Null on a cable and before the first reading. */
  resources(): ResourceView[] | null {
    this.bringUpToDate(this.index);
    return this.unit.shared.site.resources;
  }

  /** Brings every station that follows this craft up to now. */
  tick() { this.all(); }

  /** Where the passes of this craft over every site are, from the schedule. Null while they are not real ones or the link is a cable. */
  sitePasses(): { site: string; name: string; passes: PredictedPass[] }[] | null {
    const meta = this.meta();
    if (this.truth?.state.linkMode !== 'MISSION' || meta.generator !== 'ootk-live') return null;
    return this.units.flatMap(({ id }, i) => { const place = this.place(i); return place ? [{ site: id, name: place.station.name, passes: predictedPasses(meta, place.passes) }] : []; });
  }

  /** Mission seconds in one second. Null before the first state. */
  get rate(): number | null { return this.truth?.state.rate ?? null; }

  receiveChain(): ReceiveChainView {
    this.bringUpToDate(this.index);
    return this.station.receiveView();
  }

  equipment(): StationEquipmentView {
    this.bringUpToDate(this.index);
    return this.station.equipmentView();
  }

  stationTruth(): StationTruthView {
    this.bringUpToDate(this.index);
    return this.station.truthView();
  }

  /** Changes something at the station now, so the next frame meets the station as it is after the change. */
  operate<T>(change: (station: GroundStation) => T): T {
    this.bringUpToDate(this.index);
    const result = change(this.station);
    this.sites.version++; this.unit.shared.site.changed();
    return result;
  }

  /** Whether a frame sent now in this direction arrives. Every call is one frame. */
  passes(direction: LinkDirection): boolean {
    const now = this.current();
    let chance: number;
    if (direction === 'up') {
      if (!now) return true;
      if (!this.relay) this.unit.contacts.frameSent();
      chance = frameChance(this.relay ? this.relayed()!.up : now.up);
    } else {
      const relayed = this.relayed();
      const chances = [...this.all().flatMap((n) => (n ? [frameChance(n.station.downlink)] : [])), ...(relayed ? [frameChance(relayed.down)] : [])];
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

  private symbolErrors(budget: Pick<Direction, 'ebN0Db'> | null, direction: LinkDirection): number {
    return budget ? bpskSymbolErrorRate(budget.ebN0Db, CODE_RATE[direction]) : 0.5;
  }

  /** The chance that one channel symbol is wrong: null on a cable, 0.5 (nothing arrives) without a signal. */
  symbolErrorRate(direction: 'down' | 'up'): number | null {
    const now = this.current();
    const relayed = this.relayed();
    if (direction === 'up') return now && this.symbolErrors(relayed ? relayed.up : now.up, 'up');
    // The best site's. This ignores the small gain of combining what several sites receive.
    const rates = this.all().flatMap((n) => (n ? [this.symbolErrors(n.station.hasSignal ? n.station.downlink : null, 'down')] : []));
    if (relayed) rates.push(this.symbolErrors(relayed.down, 'down'));
    return rates.length ? Math.min(...rates) : null;
  }

  /** Counts a coded frame. Whether it arrived follows from its symbols. */
  count(direction: 'down' | 'up', arrived: boolean) {
    const sites = direction === 'up' ? [this.current()] : this.all();
    if (!sites.some(Boolean)) return;
    if (direction === 'up' && !this.relay) this.unit.contacts.frameSent();
    this.counts[direction][arrived ? 'arrived' : 'lost']++;
  }

  /**
   * Records a received frame in one contact record only, as the ground keeps one copy: that of the selected site if it has
   * a signal, else of the site that receives best. What came only through a relay is in none: with one in use, a site
   * whose signal is too weak to read gets no frame. `lost` as in `ContactRecorder.frameReceived`.
   */
  frameReceived(stream: number, lost: number) {
    const margins = this.all().map((n) => {
      const marginDb = n?.station.hasSignal ? n.station.downlink?.marginDb ?? null : null;
      return this.relay && marginDb !== null && marginDb < 0 ? null : marginDb;
    });
    if (this.relay && margins.every((m) => m === null) && this.current()) return;
    const best = margins[this.index] !== null ? this.index
      : margins.reduce<number>((found, m, i) => (m !== null && (margins[found] === null || m > margins[found]!) ? i : found), this.index);
    this.units[best]!.contacts.frameReceived(stream, lost);
  }

  /** Counts a command in the contact record of the selected site. One that goes through a relay is in none. */
  commandSent(commandId: number) { if (!this.relay || !this.current()) this.unit.contacts.commandSent(commandId); }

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
      const pass = place && predictedPasses(meta, place.passes).find((p) => p.losMs > this.timeAt(i));
      return [{
        id: unit.id, name: place!.station.name, radiates: i === selected, ...(this.sites.isShared ? { follows: this.sites.follows(i)! as SiteView['follows'] } : {}), state, marginDb, dish,
        pass: pass ? { aosMs: pass.aosMs, losMs: pass.losMs, maxElevationDeg: pass.maxElevationDeg } : null,
      }];
    });
  }

  /**
   * Whether the ground can expect an answer from the craft: the selected site has a signal or a cable, or another site has a
   * signal while the craft is in a pass of the selected one, whose dish follows it and whose amplifier gives power.
   * With a relay in use: the relay or a site can read the craft.
   */
  get isTwoWay(): boolean {
    const relayed = this.relayed();
    // Commands go through the relay, and the answer may come back through it or straight to any site.
    if (relayed) return (relayed.down !== null && relayed.down.marginDb >= 0) || (this.isInView && this.siteViews().some((v) => v.state === 'locked'));
    if (this.current() && !this.holds(this.index)) return false;
    const isUp = (state: RadioView['state']) => state === 'locked' || state === 'cable';
    if (isUp(this.view().state)) return true;
    const views = this.siteViews(); const { pass } = views.find((v) => v.radiates) ?? {};
    return !!pass && this.equipment().transmit.amplifier.outputDbm !== null && this.missionTimeMs >= pass.aosMs && views.some((v) => isUp(v.state));
  }

  /**
   * The selected site can point at the craft now: its dish follows it, and the orbit that the ground expects is above the mask.
   * With a relay in use: by that orbit the relay sees it. False on a cable.
   */
  get isInView(): boolean {
    if (this.relay) return this.relayViews().some((r) => r.inUse && r.isInView);
    if (!this.current() || !this.holds(this.index)) return false;
    const place = this.place(this.index);
    return !!place && this.unit.path.orbit(place.station).look(this.missionTimeMs).contact;
  }

  private radioView(now: Now | null): RadioView {
    const d = this.craft.downlink;
    const base = { frequencyHz: d.frequencyHz, bitRateBps: d.bitRateBps, requiredEbN0Db: d.requiredEbN0Db, ...(d.relayBitRateBps && { relayBitRateBps: d.relayBitRateBps }) };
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
    const now = this.current(), relayed = this.relayed();
    return {
      counts: structuredClone(this.counts),
      ...(relayed ? { relay: {
        id: this.relay!.relay.id, isBehindEarth: relayed.geometry.isBehindEarth, isInView: relayed.geometry.isInView, rangeKm: relayed.geometry.rangeKm, antenna: relayed.antenna,
        downMarginDb: relayed.down?.marginDb ?? null, upMarginDb: relayed.up && (this.framed ? relayed.up.ebN0Db - CODED_UPLINK_EBN0_DB : relayed.up.marginDb),
      } } : {}),
      now: now && {
        transmitting: now.craft.transmitting, azDeg: now.geometry.azDeg, elDeg: now.geometry.elDeg, rangeKm: now.geometry.rangeKm,
        pointingErrorDeg: now.station.pointingErrorDeg, antenna: now.link.antenna,
        downMarginDb: now.station.downlink?.marginDb ?? null, upMarginDb: now.up && (this.framed ? now.up.ebN0Db - CODED_UPLINK_EBN0_DB : now.up.marginDb),
      },
    };
  }
}
