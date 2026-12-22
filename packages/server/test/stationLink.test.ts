import { describe, expect, it } from 'vitest';
import { S_BAND_LEO_3M7 as DISH, apertureEfficiency, peakGainDbi, pointingLossDb } from '@klgs/equipment';
import { KLSAT_TLE, OrbitModel } from '@klgs/passes';
import { DEFAULT_GROUND_RADIO, linkState } from '@klgs/space-link';
import type { CraftRadio, LinkGeometry } from '@klgs/space-link';
import { apertureGainDbi, axialRatioFromOppositeHandLossDb, blockageEfficiency, circularPolarizationLossDb, dishPointingLossDb, ruzeEfficiency } from 'rftk';
import { StationLink } from '../src/stationLink';

/** The craft and geometry of the anchors in space-link's link test. */
const craft: CraftRadio = {
  downlink: { frequencyHz: 2.245e9, powerW: 1, bitRateBps: 1e6, requiredEbN0Db: 6 },
  uplink: { frequencyHz: 2.067e9, systemTemperatureK: 500, bitRateBps: 32000, requiredEbN0Db: 11 }, lineLossDb: 1,
  antennas: [{ boresight: [0, 0, 1], peakGainDbi: 6, beamwidthDeg: 90, floorGainDbi: -12 }],
};
const g: LinkGeometry = { azDeg: 10, elDeg: 40, rangeKm: 1500, dopplerFactor: 1, toStationBody: [0, 0, 1] };
const T0 = Date.UTC(2026, 11, 19, 6);

describe('the link of the first station, against the anchors of the bare link budget', () => {
  const link = new StationLink('test');
  link.track(T0, () => g);
  const now = link.budget(craft, DEFAULT_GROUND_RADIO, g);
  const bare = linkState(craft, DEFAULT_GROUND_RADIO, g, g);
  /** What the dish description adds over a plain aperture at 0.55 overall with perfect pointing and matched polarization, dB. */
  const terms = (frequencyHz: number) => ({
    illumination: 10 * Math.log10(DISH.efficiency / DEFAULT_GROUND_RADIO.dish.efficiency),
    surface: 10 * Math.log10(ruzeEfficiency({ surfaceRmsM: DISH.surfaceRmsM!, frequencyHz })),
    blockage: 10 * Math.log10(blockageEfficiency({ blockedAreaFraction: DISH.blockageFraction! })),
    jitter: -pointingLossDb(DISH, 0, frequencyHz),
    polarization: -circularPolarizationLossDb({ axialRatio: axialRatioFromOppositeHandLossDb(DISH.xpdDb!), hand: 'matched' }),
  });
  const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b);

  it('has the overall efficiency of the ground radio, with blockage and surface error counted once', () => {
    for (const f of [craft.downlink.frequencyHz, craft.uplink.frequencyHz]) expect(apertureEfficiency(DISH, f)).toBeCloseTo(DEFAULT_GROUND_RADIO.dish.efficiency, 2);
  });
  it('differs on the downlink by illumination, surface, blockage, servo jitter and polarization', () => {
    const t = terms(craft.downlink.frequencyHz);
    expect(t.surface).toBeCloseTo(-0.0385, 3); expect(t.blockage).toBeCloseTo(-0.4455, 3);
    expect(t.jitter).toBeCloseTo(-0.0047, 3); expect(t.polarization).toBeCloseTo(-0.0137, 3);
    expect(now.down!.cn0DbHz - bare.down!.cn0DbHz).toBeCloseTo(sum(t), 6);
    expect(now.down!.cn0DbHz).toBeCloseTo(83.5256, 3);
  });
  it('differs on the uplink by the same, with no feed loss: the power is given at the feed', () => {
    const t = terms(craft.uplink.frequencyHz);
    expect(now.up!.cn0DbHz - bare.up!.cn0DbHz).toBeCloseTo(sum(t), 6);
    expect(now.up!.cn0DbHz).toBeCloseTo(88.8033, 3);
  });
  it('takes the aperture gain from the dish description', () => {
    const f = craft.downlink.frequencyHz;
    expect(peakGainDbi(DISH, f)).toBeCloseTo(apertureGainDbi({ diameterM: DISH.diameterM, frequencyHz: f, efficiency: apertureEfficiency(DISH, f) }), 9);
  });
  it('charges jitter once, on top of the plain separation', () => {
    const off = new StationLink('test'); off.track(T0, () => ({ azDeg: 10, elDeg: 41 }));
    const p = off.budget(craft, DEFAULT_GROUND_RADIO, g);
    expect(p.pointingErrorDeg).toBeCloseTo(1, 9);
    const f = craft.downlink.frequencyHz;
    expect(now.down!.carrierDbw - p.down!.carrierDbw).toBeCloseTo(pointingLossDb(DISH, 1, f) - pointingLossDb(DISH, 0, f), 9);
  });
});

describe('the pedestal on a pass of the scheduled orbit', () => {
  const orbit = new OrbitModel(KLSAT_TLE);
  const predict = (utcMs: number) => orbit.look(utcMs);
  /** A sampled pass: the first one after T0, from 10 degrees up. */
  const pass = () => {
    let t = T0; while (orbit.look(t).elDeg < 10) t += 10_000;
    const from = t; while (orbit.look(t).elDeg >= 10) t += 1000;
    return { from, to: t };
  };

  it('keeps up with the prediction', () => {
    const link = new StationLink('test'); const { from, to } = pass(); let worst = 0;
    for (let t = from; t < to; t += 1300) {
      const dish = link.track(t, predict); const look = predict(t);
      const d2r = Math.PI / 180;
      const cos = Math.sin(dish.elDeg * d2r) * Math.sin(look.elDeg * d2r) + Math.cos(dish.elDeg * d2r) * Math.cos(look.elDeg * d2r) * Math.cos((dish.azDeg - look.azDeg) * d2r);
      worst = Math.max(worst, Math.acos(Math.min(1, cos)) / d2r);
    }
    expect(worst).toBeLessThan(0.1);
  });
});
