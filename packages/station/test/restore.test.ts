import { describe, expect, it } from 'vitest';
import { rig } from './rig';

/** A run file is JSON, so a value JSON cannot hold would be lost there. */
const throughFile = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

describe('a saved ground station', () => {
  it('goes on step for step like a station that was never stopped', () => {
    const first = rig(); first.run(90_000);
    const saved = first.save();
    expect(throughFile(saved)).toEqual(saved);
    const second = rig(throughFile(saved));
    expect(second.run(20_000)).toEqual(first.run(20_000));
    expect(second.station.receiveView()).toEqual(first.station.receiveView());
    expect(throughFile(second.save())).toEqual(throughFile(first.save()));
  });

  it('goes on with the warm-up instead of starting it again', () => {
    const first = rig(); first.run(3_000);
    const early = first.save();
    first.run(600_000);
    const cold = rig(throughFile(early)); const warm = rig(throughFile(first.save()));
    cold.run(1_000); warm.run(1_000);
    expect(cold.station.frontEnd.snapshot()).not.toEqual(warm.station.frontEnd.snapshot());
    first.run(1_000);
    expect(warm.station.frontEnd.snapshot()).toEqual(first.station.frontEnd.snapshot());
  });

  it('drives the dish from where it stopped after a long time off', () => {
    const first = rig(); first.run(5_000);
    const saved = throughFile(first.save());
    const at = first.station.pedestal.state.azimuthDeg;
    // Ten minutes off: the craft moved 60 degrees on.
    const second = rig({ ...saved, utcMs: saved.utcMs + 600_000 });
    second.run(0);
    expect(second.station.pedestal.state.azimuthDeg).toBeCloseTo(at, 6);
    second.run(1_000);
    const moved = second.station.pedestal.state.azimuthDeg - at;
    expect(moved).toBeGreaterThan(0);
    expect(moved).toBeLessThan(20);
    second.run(120_000);
    expect(second.update().pointingErrorDeg!).toBeLessThan(0.1);
  });

  it('keeps a fault', () => {
    const first = rig(); first.run(5_000);
    const healthy = rig(throughFile(first.save()));
    first.station.frontEnd.buc.setCoolingFactor(3); first.run(1_000);
    const second = rig(throughFile(first.save()));
    first.run(120_000); second.run(120_000); healthy.run(121_000);
    const temperature = (r: typeof first) => r.station.frontEnd.buc.state.temperature;
    expect(temperature(second)).toBe(temperature(first));
    expect(temperature(second)).toBeGreaterThan(temperature(healthy) + 5);
  });
});
