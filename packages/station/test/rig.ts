import { fnv1a, randomStreams } from '@klgs/equipment';
import { GroundStation, S_BAND_LEO_STATION, withoutFading } from '../src';
import type { GroundStationConfig, GroundStationInput, GroundStationSnapshot, StationTarget } from '../src';

/** Most tests compare exact levels, so their air is steady. */
const STEADY = withoutFading(S_BAND_LEO_STATION);

export const T0 = Date.UTC(2026, 11, 19, 6);
export const UPLINK_HZ = 2067e6;

/** A spacecraft at 40 degrees that moves 0.1 degrees in azimuth each second, exactly as predicted. */
export const direction = (utcMs: number) => ({ azDeg: 100 + (utcMs - T0) / 10_000, elDeg: 40 });

/** A station with its host: one clock for the equipment and the mission, and seeded random streams. */
export function rig(saved?: { station: GroundStationSnapshot; random: ReturnType<ReturnType<typeof randomStreams>['snapshot']>; utcMs: number }, config: Readonly<GroundStationConfig> = STEADY) {
  const startRunMs = saved?.station.runMs ?? 0; const startUtcMs = saved?.utcMs ?? T0; let t = 0;
  const random = randomStreams(fnv1a('test'));
  const station = new GroundStation({ clock: { runMs: () => startRunMs + t, nowMs: () => startUtcMs + t }, random }, config, saved?.station);
  if (saved) random.restore(saved.random);
  const target = (): StationTarget => ({
    direction: direction(startUtcMs + t), rangeKm: 1000, dopplerFactor: 1, isTransmitting: true,
    downlink: { eirpDbm: 35, frequencyHz: 2245e6, bitRateBps: 1e6, requiredEbN0Db: 6 },
  });
  const update = (input: Partial<GroundStationInput> = {}) =>
    station.update({ predict: direction, target: target(), uplinkHz: UPLINK_HZ, downlinkHz: 2245e6, ...input });
  /** Runs `ms` in steps of 100 ms and returns the last output. */
  const run = (ms: number, input: Partial<GroundStationInput> = {}) => {
    let out = update(input);
    for (let i = 0; i < ms / 100; i++) { t += 100; out = update(input); }
    return out;
  };
  /** One update after `ms`, as with a fast mission clock. */
  const jump = (ms: number, input: Partial<GroundStationInput> = {}) => { t += ms; return update(input); };
  const save = () => structuredClone({ station: station.snapshot(), random: random.snapshot(), utcMs: startUtcMs + t });
  return { station, run, jump, update, save };
}
