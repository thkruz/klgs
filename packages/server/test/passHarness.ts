/** One whole pass of a craft that flies 1.5 s behind its prediction, seen by the server's link once per second. */
import { KLSAT_TLE, OrbitModel, buildDemoSchedule } from '@klgs/passes';
import type { ScheduleMeta } from '@klgs/passes';
import type { CraftRadio } from '@klgs/space-link';
import type { LinkTruthView, RadioView } from '@klgs/mission/api';
import type { ReceiveChainView } from '@klgs/station/types';

export const PASS_SEED = 'recorded pass';
/** The radio that KLSAT-2 declares. */
export const PASS_CRAFT: CraftRadio = {
  downlink: { frequencyHz: 2245e6, powerW: 1, bitRateBps: 1e6, requiredEbN0Db: 6 },
  uplink: { frequencyHz: 2067e6, systemTemperatureK: 500, bitRateBps: 32000, requiredEbN0Db: 11 }, lineLossDb: 1,
  antennas: [{ boresight: [0, 0, 1], peakGainDbi: 6, beamwidthDeg: 90, floorGainDbi: -12 }, { boresight: [0, 0, -1], peakGainDbi: 6, beamwidthDeg: 90, floorGainDbi: -12 }],
};
const LATE_S = 1.5;

export interface PassRow { downMarginDb: number | null; upMarginDb: number | null; carrierDbm: number | null; pointingErrorDeg: number; systemTemperatureK: number | null }
export interface PassLink { stateMessage(m: unknown): boolean; view(): RadioView; truthView(): LinkTruthView; receiveChain(): ReceiveChainView }

const demo = buildDemoSchedule({ missionId: 'm-20261219-01' });
export const passMeta: ScheduleMeta = demo.meta;
const model = new OrbitModel(KLSAT_TLE, passMeta.station);
const startMs = demo.schedule.startUtcMs;
/** The second pass of the demo window, from below the horizon to below the horizon. */
export const passStartMs = startMs + passMeta.passes[1].aosS * 1000 - 180_000;
export const PASS_SECONDS = 780;

/** The craft's `sim_state`, body z turned to the Earth. */
export function craftStateAt(utcMs: number, transmitting = true) {
  const e = model.sat.eci(new Date(utcMs - LATE_S * 1000))!;
  const r = [e.position.x, e.position.y, e.position.z]; const n = Math.hypot(...r); const [x, y, z] = r.map((c) => c / n);
  return {
    type: 'sim_state', utcMs, rate: 1, linkMode: 'MISSION', transmitting, rKm: r, vKmS: [e.velocity.x, e.velocity.y, e.velocity.z],
    q: [-y, x, 0, 1 + z].map((c) => c / Math.sqrt(2 + 2 * z)),
  };
}

/** Flies the pass. `link` gets the clock it must run on. */
export function flyPass(make: (now: () => number) => PassLink): PassRow[] {
  let t = passStartMs; const link = make(() => t); const rows: PassRow[] = [];
  for (let i = 0; i < PASS_SECONDS; i++, t += 1000) {
    if (!link.stateMessage(craftStateAt(t))) throw new Error('state refused');
    const { now } = link.truthView();
    rows.push({
      downMarginDb: now!.downMarginDb, upMarginDb: now!.upMarginDb, carrierDbm: link.view().carrierDbm, pointingErrorDeg: now!.pointingErrorDeg!,
      systemTemperatureK: link.receiveChain().systemTemperatureK,
    });
  }
  return rows;
}
