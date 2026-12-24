import type { Satellite } from 'ootk';
import { nadirBody, relayDelayMs, relayGeometry, relayLinkState } from '@klgs/space-link';
import type { CraftRadio, CraftState, Relay, RelayDirection, RelayGeometry, RelayLinkState } from '@klgs/space-link';
import type { RelayBudgetView, RelayView } from '@klgs/mission/api';
import { CODED_UPLINK_EBN0_DB, lessBy } from './sitePath';

/** How far ahead, in what steps and to what accuracy the ground looks for the next time in view. */
const SEARCH_MS = 3 * 3_600_000, STEP_MS = 60_000, EDGE_MS = 1000;

/** The path between one craft and one relay spacecraft, with the ground terminal behind it. */
export class RelayPath {
  constructor(readonly relay: Relay) {}
  private found: { sat: Satellite; fromMs: number; window: RelayView['window'] } | null = null;

  /** What really happens. `down` is null while the relay cannot see the craft or the craft does not transmit. */
  at(radio: CraftRadio, craft: CraftState, noiseDb: { down: number; up: number }): { geometry: RelayGeometry; antenna: RelayLinkState['antenna']; delayMs: number; down: RelayDirection | null; up: RelayDirection | null } {
    const geometry = relayGeometry(craft, this.relay);
    const link = relayLinkState(radio, this.relay, geometry, craft.downlinkBitRateBps);
    return {
      geometry, antenna: link.antenna, delayMs: relayDelayMs(this.relay, geometry.rangeKm),
      down: craft.transmitting && link.return ? lessBy(link.return, noiseDb.down) : null, up: link.forward && lessBy(link.forward, noiseDb.up),
    };
  }

  /** What the ground expects from its own orbit prediction and the published radio of a craft that points to nadir. */
  expected(radio: CraftRadio, sat: Satellite, utcMs: number, bitRateBps: number, framed: boolean): Pick<RelayView, 'isInView' | 'window' | 'delayMs' | 'expected'> {
    const { state, geometry } = this.predicted(sat, utcMs), window = this.window(sat, utcMs);
    if (!geometry.isInView) return { isInView: false, window, delayMs: null, expected: null };
    const link = relayLinkState(radio, this.relay, { ...geometry, toRelayBody: nadirBody(state, geometry.toRelayBody) }, bitRateBps);
    const view = ({ craftHopCn0DbHz, feederCn0DbHz, cn0DbHz, marginDb }: RelayDirection): RelayBudgetView => ({ craftHopCn0DbHz, feederCn0DbHz, cn0DbHz, marginDb });
    const forward = link.forward!;
    return {
      isInView: true, window, delayMs: relayDelayMs(this.relay, geometry.rangeKm),
      expected: { bitRateBps, forward: view(framed ? { ...forward, marginDb: forward.ebN0Db - CODED_UPLINK_EBN0_DB } : forward), return: view(link.return!) },
    };
  }

  /** With no turn of the body, the directions come out in inertial axes. */
  private predicted(sat: Satellite, utcMs: number) {
    const { position: p, velocity: v } = sat.eci(new Date(utcMs))!;
    const state: CraftState = { utcMs, rate: 1, linkMode: 'MISSION', transmitting: true, rKm: [p.x, p.y, p.z], vKmS: [v.x, v.y, v.z], q: [0, 0, 0, 1] };
    return { state, geometry: relayGeometry(state, this.relay) };
  }

  /** The present time in view, or the next one. */
  private window(sat: Satellite, utcMs: number): RelayView['window'] {
    const { found } = this;
    // A window stands until it ends, and an empty search until a step later. A jump back in time starts a new search.
    if (found?.sat === sat && utcMs >= found.fromMs && utcMs < (found.window?.toMs ?? found.fromMs + STEP_MS)) return found.window;
    const sees = (ms: number) => this.predicted(sat, ms).geometry.isInView;
    /** The moment of the change between two moments with different answers. */
    const edge = (before: number, after: number) => {
      const was = sees(before);
      while (after - before > EDGE_MS) { const mid = (before + after) / 2; if (sees(mid) === was) before = mid; else after = mid; }
      return after;
    };
    const endMs = utcMs + SEARCH_MS;
    let fromMs: number | null = sees(utcMs) ? utcMs : null, toMs: number | null = null;
    for (let ms = utcMs; ms < endMs && toMs === null; ms += STEP_MS) {
      const isIn = sees(ms + STEP_MS);
      if (fromMs === null && isIn) fromMs = edge(ms, ms + STEP_MS);
      else if (fromMs !== null && !isIn) toMs = edge(ms, ms + STEP_MS);
    }
    const window = fromMs === null ? null : { fromMs, toMs: toMs ?? endMs };
    this.found = { sat, fromMs: utcMs, window };
    return window;
  }
}
