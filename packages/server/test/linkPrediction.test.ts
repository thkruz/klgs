import { describe, expect, it } from 'vitest';
import { KLSAT_TLE, OrbitModel } from '@klgs/passes';
import { nadirLook } from '@klgs/space-link';
import { S_BAND_LEO_STATION, linkPredictor, withoutFading } from '@klgs/station';
import { RadioLink } from '../src/radioLink';
import { PASS_CRAFT, PASS_SEED, passMeta } from './passHarness';

type V3 = [number, number, number];
const unit = (a: V3): V3 => { const n = Math.hypot(...a); return [a[0] / n, a[1] / n, a[2] / n]; };
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const model = new OrbitModel(KLSAT_TLE, passMeta.station);

/** A craft exactly where the ground predicts it, camera side (body -Y) down and body +Z forward: NADIR of the protocol. */
function nadirState(utcMs: number) {
  const e = model.sat.eci(new Date(utcMs))!; const r: V3 = [e.position.x, e.position.y, e.position.z]; const v: V3 = [e.velocity.x, e.velocity.y, e.velocity.z];
  const up = unit(r); const along = v[0] * up[0] + v[1] * up[1] + v[2] * up[2];
  const forward = unit([v[0] - along * up[0], v[1] - along * up[1], v[2] - along * up[2]]);
  // The columns of the body to inertial matrix are where X, Y and Z of the body point. Then its quaternion.
  const [x, y, z] = [cross(up, forward), up, forward];
  const t = [x[0] + y[1] + z[2], x[0] - y[1] - z[2], y[1] - x[0] - z[2], z[2] - x[0] - y[1]];
  const i = t.indexOf(Math.max(...t)); const s = 2 * Math.sqrt(1 + t[i]);
  const q = [
    [(y[2] - z[1]) / s, (z[0] - x[2]) / s, (x[1] - y[0]) / s, s / 4],
    [s / 4, (y[0] + x[1]) / s, (z[0] + x[2]) / s, (y[2] - z[1]) / s],
    [(y[0] + x[1]) / s, s / 4, (z[1] + y[2]) / s, (z[0] - x[2]) / s],
    [(z[0] + x[2]) / s, (z[1] + y[2]) / s, s / 4, (x[1] - y[0]) / s],
  ][i];
  return { type: 'sim_state', utcMs, rate: 1, linkMode: 'MISSION', transmitting: true, rKm: r, vKmS: v, q };
}

const passStart = (i: number) => Date.parse(passMeta.startIso) + passMeta.passes[i].aosS * 1000;

/** The simulated station over one whole pass, once per second, beside what was predicted before the pass. */
function fly(passIndex: number) {
  let now = passStart(passIndex) - 180_000;
  const link = new RadioLink(PASS_CRAFT, PASS_SEED, () => passMeta, () => now, undefined, undefined, withoutFading(S_BAND_LEO_STATION));
  link.stateMessage(nadirState(now));
  const prediction = link.prediction()!;
  const measured = new Map<number, { down: number | null; up: number | null }>();
  for (; now <= prediction.pass.losMs; now += 1000) {
    link.stateMessage(nadirState(now));
    measured.set(now, { down: link.view().marginDb, up: link.truthView().now!.upMarginDb });
  }
  return { prediction, measured };
}

describe('the predicted margin of a pass', () => {
  const highest = passMeta.passes.reduce((best, p, i) => (p.maxElDeg > passMeta.passes[best].maxElDeg ? i : best), 0);

  it.each([1, highest])('agrees with the station in good order within 0.5 dB above 10 degrees, pass %i', (passIndex) => {
    const { prediction, measured } = fly(passIndex);
    expect(prediction.pass.aosMs).toBe(passStart(passIndex));
    const high = prediction.points.filter((p) => p.elevationDeg > 10);
    expect(high.length).toBeGreaterThan(10);
    const worst = { down: 0, up: 0 };
    let compared = 0;
    for (const p of high) {
      const m = measured.get(p.utcMs); if (!m) continue;
      compared++;
      worst.up = Math.max(worst.up, Math.abs(p.upMarginDb! - m.up!));
      // Below the detection limit the receiver reports nothing: then the prediction must be there too.
      if (m.down === null) expect(p.downMarginDb!).toBeLessThan(-2.5);
      else worst.down = Math.max(worst.down, Math.abs(p.downMarginDb! - m.down));
    }
    expect(compared).toBeGreaterThan(10);
    expect(worst.down).toBeLessThan(0.5);
    expect(worst.up).toBeLessThan(0.5);
  }, 120_000);

  it('is the same whatever really happens, and is made once for a pass', () => {
    let now = passStart(0) + 60_000;
    const link = new RadioLink(PASS_CRAFT, PASS_SEED, () => passMeta, () => now);
    expect(link.prediction()).toBeNull(); // no state yet: a cable
    link.stateMessage(nadirState(now));
    const first = link.prediction()!;
    expect(first.assumption).toEqual({ pointing: 'nadir', nadirAxis: [0, -1, 0], forwardAxis: [0, 0, 1] });
    link.setNoise('down', 20); link.operate((s) => s.setFault('lnb', true));
    link.stateMessage({ ...nadirState(now), q: [0, 0, 0, 1], transmitting: false });
    now += 5000;
    expect(link.prediction()).toBe(first);
    const other = new RadioLink(PASS_CRAFT, 'another seed', () => passMeta, () => now);
    other.setNoise('down', 20); other.operate((s) => s.setFault('lnb', true));
    other.stateMessage({ ...nadirState(now), q: [0, 0, 0, 1] });
    expect(other.prediction()).toEqual(first);
    // The next pass is a new one.
    now = first.pass.losMs + 1000;
    link.stateMessage(nadirState(now));
    expect(link.prediction()!.pass.aosMs).toBe(passStart(1));
    // After the last pass of the schedule there is none.
    now = Date.parse(passMeta.startIso) + passMeta.passes[passMeta.passes.length - 1].losS * 1000 + 1000;
    link.stateMessage(nadirState(now));
    expect(link.prediction()).toBeNull();
  });

  it('is null on a cable', () => {
    const now = passStart(1);
    const link = new RadioLink(PASS_CRAFT, PASS_SEED, () => passMeta, () => now);
    link.stateMessage({ ...nadirState(now), linkMode: 'ENGINEERING' });
    expect(link.prediction()).toBeNull();
  });

  it('gives no margin below the horizon', () => {
    const at = linkPredictor(S_BAND_LEO_STATION, PASS_CRAFT, (utcMs) => {
      const s = nadirState(utcMs);
      return nadirLook(PASS_CRAFT, passMeta.station, { utcMs, rKm: s.rKm, vKmS: s.vKmS });
    });
    expect(at(passStart(1) - 600_000)).toMatchObject({ downMarginDb: null, upMarginDb: null });
  });
});
