import { KLSAT_TLE, OrbitModel } from '@klgs/passes';
import type { ScheduleMeta } from '@klgs/passes';
import { advance, frameChance, geometry, parseCraftState, seededRandom } from '@klgs/space-link';
import type { CraftRadio, CraftState, LinkGeometry, LinkState, Pointing } from '@klgs/space-link';
import type { LinkTruthView, RadioView, ReceiveChainView } from '@klgs/mission/api';
import type { ReceiveChain } from './receiveChain';
import { DEFAULT_STATION_RADIO, StationLink } from './stationLink';
import type { StationRadio } from './stationLink';

/** Below this margin the receiver has no signal to report at all. */
const DETECT_DB = -3;
/** The link changes slowly, so one budget serves a burst of frames. */
const REUSE_MS = 100;

interface Now { craft: CraftState; geometry: LinkGeometry; dish: Pointing; link: LinkState }

/**
 * The modeled radio path of one simulated craft: it decides per frame whether it arrives. The craft's true state comes from
 * the simulator; the dish tracks where the ground's own prediction puts the craft, so a wrong prediction costs signal.
 */
export class RadioLink {
  private truth: { state: CraftState; at: number } | null = null;
  private cached: { at: number; now: Now | null } | null = null;
  private model: { key: string; orbit: OrbitModel } | null = null;
  private random: () => number;
  private readonly station: StationLink;
  private counts = { down: { arrived: 0, lost: 0 }, up: { arrived: 0, lost: 0 } };

  /** `ground` is asked at every budget, so equipment models can change it while the link runs. */
  constructor(public craft: CraftRadio, seed: string, private meta: () => ScheduleMeta, private now: () => number,
    private ground: () => StationRadio = () => DEFAULT_STATION_RADIO, private chain?: ReceiveChain) {
    this.random = seededRandom(seed); this.station = new StationLink(seed);
  }

  /** A new connection: the craft sends its state again right after the hello. */
  connected(craft: CraftRadio) { this.craft = craft; this.truth = null; this.cached = null; }

  stateMessage(m: unknown): boolean {
    const state = parseCraftState(m);
    if (!state) return false;
    this.truth = { state, at: this.now() }; this.cached = null;
    return true;
  }

  /** Null while the link is a cable: ENGINEERING mode, no state yet, or a schedule whose contacts are not real passes. */
  private current(): Now | null {
    const at = this.now();
    if (this.cached && at - this.cached.at < REUSE_MS && at >= this.cached.at) return this.cached.now;
    const meta = this.meta(); let now: Now | null = null;
    if (this.truth && this.truth.state.linkMode === 'MISSION' && meta.generator === 'ootk-live') {
      const key = JSON.stringify(meta.station);
      if (this.model?.key !== key) this.model = { key, orbit: new OrbitModel(KLSAT_TLE, meta.station) };
      const craft = advance(this.truth.state, ((at - this.truth.at) / 1000) * this.truth.state.rate);
      const { orbit } = this.model; const dish = this.station.track(craft.utcMs, (utcMs) => orbit.look(utcMs));
      const g = geometry(craft, meta.station);
      now = { craft, geometry: g, dish, link: this.station.budget(this.craft, this.ground(), g) };
    }
    this.cached = { at, now };
    // After the budget, so the link has used the chain's last completed step.
    this.chain?.step(now ? this.carrierDbm(now) : null, this.station.systemNoise(this.craft.downlink.frequencyHz, 0).antennaAtLnaK);
    return now;
  }

  /** The downlink at the LNA input while the receiver has a signal to report. */
  private carrierDbm(now: Now): number | null {
    const down = now.craft.transmitting ? now.link.down : null;
    return down && down.marginDb >= DETECT_DB ? down.carrierDbw + 30 : null;
  }

  receiveChain(): ReceiveChainView | null {
    this.current();
    return this.chain?.view() ?? null;
  }

  /** Whether a frame sent now in this direction arrives. Every call is one frame. */
  passes(direction: 'down' | 'up'): boolean {
    const now = this.current();
    if (!now) return true;
    const arrived = this.random() < frameChance(now.link[direction]);
    this.counts[direction][arrived ? 'arrived' : 'lost']++;
    return arrived;
  }

  /** What the ground station itself can know. */
  view(): RadioView {
    const now = this.current(); const d = this.craft.downlink;
    const base = { frequencyHz: d.frequencyHz, bitRateBps: d.bitRateBps, requiredEbN0Db: d.requiredEbN0Db };
    const none = { carrierDbm: null, ebN0Db: null, marginDb: null, dopplerHz: null };
    if (!now) return { ...base, ...none, state: 'cable', dish: null };
    const down = now.craft.transmitting ? now.link.down : null;
    if (!down || down.marginDb < DETECT_DB) return { ...base, ...none, state: 'none', dish: now.dish };
    return {
      ...base, state: down.marginDb >= 0 ? 'locked' : 'weak', dish: now.dish,
      carrierDbm: down.carrierDbw + 30, ebN0Db: down.ebN0Db, marginDb: down.marginDb, dopplerHz: now.link.dopplerHz,
    };
  }

  /** What really happens, for the instructor. */
  truthView(): LinkTruthView {
    const now = this.current();
    return {
      counts: structuredClone(this.counts),
      now: now && {
        transmitting: now.craft.transmitting, azDeg: now.geometry.azDeg, elDeg: now.geometry.elDeg, rangeKm: now.geometry.rangeKm,
        pointingErrorDeg: now.link.pointingErrorDeg, antenna: now.link.antenna,
        downMarginDb: now.link.down?.marginDb ?? null, upMarginDb: now.link.up?.marginDb ?? null,
      },
    };
  }
}
