// Drives a pedestal with a simulated beacon peak the pedestal is not told about.
import { SimulationClock } from '../src/clock';
import { Pedestal, type PedestalConfig, type PedestalInput, type PedestalSaved } from '../src/pedestal';
import { randomStreams } from '../src/random';

export const BEAMWIDTH_DEG = 1;
const loss = (offAxisDeg: number) => 12 * (offAxisDeg / BEAMWIDTH_DEG) ** 2;

export function rig(config: PedestalConfig = {}, saved: PedestalSaved = {}) {
  const sim = new SimulationClock();
  // Run time and UTC can be moved apart to make a clock jump.
  const offset = { runMs: 0, utcMs: 0 };
  const clock = { runMs: () => sim.runMs() + offset.runMs, nowMs: () => sim.nowMs() + offset.utcMs };
  const ctx = { clock, random: randomStreams(1) };
  const pedestal = new Pedestal(ctx, config, saved);
  const world = {
    predicted: { azDeg: 100, elDeg: 30 } as { azDeg: number; elDeg: number; polarizationSkewDeg?: number } | null,
    /** Where the beacon really comes from. */
    actual: { azDeg: 100, elDeg: 30 },
    peakCnDb: 20 as number | null,
    more: {} as Partial<PedestalInput>,
  };
  const step = () => {
    sim.step();
    const cn = world.peakCnDb === null ? null : world.peakCnDb - loss(pedestal.separationDeg(world.actual));
    return pedestal.update({ prediction: world.predicted, beaconCnDb: cn, beamwidthDeg: BEAMWIDTH_DEG, patternLossDb: loss, ...world.more });
  };
  const run = (seconds: number) => {
    let out = pedestal.outputs;
    for (let n = Math.round(seconds * 60); n > 0; n--) out = step();
    return out;
  };
  /** Program track on a target, pedestal already on the prediction. */
  const track = () => {
    pedestal.setTrackingMode('program-track');
    pedestal.setTarget(1);
    pedestal.setAzimuth(100);
    pedestal.setElevation(30);
    run(1);
  };
  return { pedestal, world, offset, ctx, step, run, track };
}
