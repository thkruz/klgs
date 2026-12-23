import { describe, expect, it } from 'vitest';
import { S_BAND_LEO_3M7 as DISH, apertureEfficiency, fnv1a, groundFraction, patternGainDbi, patternRings, peakGainDbi, pointingLossDb, randomStreams } from '@klgs/equipment';
import type { Direction } from '@klgs/equipment';
import { KLSAT_TLE, OrbitModel } from '@klgs/passes';
import { DEFAULT_GROUND_RADIO, directionBudget, linkState } from '@klgs/space-link';
import type { CraftRadio, LinkGeometry } from '@klgs/space-link';
import { apertureGainDbi, axialRatioFromOppositeHandLossDb, blockageEfficiency, circularPolarizationLossDb, ruzeEfficiency } from 'rftk';
import { GroundStation, S_BAND_LEO_STATION, withoutFading } from '@klgs/station';

/** The craft and geometry of the anchors in space-link's link test. */
const craft: CraftRadio = {
  downlink: { frequencyHz: 2.245e9, powerW: 1, bitRateBps: 1e6, requiredEbN0Db: 6 },
  uplink: { frequencyHz: 2.067e9, systemTemperatureK: 500, bitRateBps: 32000, requiredEbN0Db: 11 }, lineLossDb: 1,
  antennas: [{ boresight: [0, 0, 1], peakGainDbi: 6, beamwidthDeg: 90, floorGainDbi: -12 }],
};
const g: LinkGeometry = { azDeg: 10, elDeg: 40, rangeKm: 1500, dopplerFactor: 1, toStationBody: [0, 0, 1] };
const T0 = Date.UTC(2026, 11, 19, 6);
/** Craft antenna on boresight, less its line loss, dB. */
const CRAFT_GAIN_DB = 5;

/** The station joined with the craft, as the server does it. The dish follows `look`. */
function rig(look: Direction | ((utcMs: number) => Direction) = g, rainMmH: () => number = () => 0) {
  let t = T0; const predict = typeof look === 'function' ? look : () => look;
  const station = new GroundStation({ clock: { runMs: () => t - T0, nowMs: () => t }, random: randomStreams(fnv1a('test')) }, withoutFading(S_BAND_LEO_STATION));
  const budget = (geo: LinkGeometry = g, c = craft) => {
    const out = station.update({
      predict, uplinkHz: c.uplink.frequencyHz, downlinkHz: c.downlink.frequencyHz, rainRateMmH: rainMmH(),
      target: { direction: { azDeg: geo.azDeg, elDeg: geo.elDeg }, rangeKm: geo.rangeKm, dopplerFactor: geo.dopplerFactor, isTransmitting: true, downlink: { ...c.downlink, eirpDbm: 30 + CRAFT_GAIN_DB } },
    });
    const { downlink: d, uplink: u } = out;
    return {
      ...out, down: d && { ...d, carrierDbw: d.carrierDbm - 30 },
      up: u && directionBudget(u.isotropicPowerDbm - 30 + CRAFT_GAIN_DB, c.uplink.systemTemperatureK, c.uplink),
    };
  };
  const noise = () => station.systemNoise(craft.downlink.frequencyHz, station.frontEnd.lnb.state.noiseTemperature);
  return { station, budget, noise, to: (utcMs: number) => { t = utcMs; } };
}

describe('the link of the first station, against the anchors of the bare link budget', () => {
  const now = rig().budget();
  const bare = linkState(craft, DEFAULT_GROUND_RADIO, g, g);
  /** What the dish description adds over a plain aperture at 0.55 overall with perfect pointing and matched polarization, dB. */
  const terms = (frequencyHz: number) => ({
    illumination: 10 * Math.log10(DISH.efficiency / DEFAULT_GROUND_RADIO.dish.efficiency),
    surface: 10 * Math.log10(ruzeEfficiency({ surfaceRmsM: DISH.surfaceRmsM!, frequencyHz })),
    blockage: 10 * Math.log10(blockageEfficiency({ blockedAreaFraction: DISH.blockageFraction! })),
    jitter: -pointingLossDb(DISH, 0, frequencyHz),
    polarization: -circularPolarizationLossDb({ axialRatio: axialRatioFromOppositeHandLossDb(DISH.xpdDb!), hand: 'matched' }),
  });
  /** Gas at 40 degrees instead of the 1 dB of the bare budget, and 86.37 K with 0.035 K of low ground instead of its 150 K (worked out below). */
  const gas = { down: 1 - 0.05518, up: 1 - 0.05471 };
  const noise = 10 * Math.log10(150 / 86.405);
  const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b);

  it('has the overall efficiency of the ground radio, with blockage and surface error counted once', () => {
    for (const f of [craft.downlink.frequencyHz, craft.uplink.frequencyHz]) expect(apertureEfficiency(DISH, f)).toBeCloseTo(DEFAULT_GROUND_RADIO.dish.efficiency, 2);
  });
  it('differs on the downlink by illumination, surface, blockage, servo jitter, polarization, gas and noise', () => {
    const t = terms(craft.downlink.frequencyHz);
    expect(t.surface).toBeCloseTo(-0.0385, 3); expect(t.blockage).toBeCloseTo(-0.4455, 3);
    expect(t.jitter).toBeCloseTo(-0.0047, 3); expect(t.polarization).toBeCloseTo(-0.0137, 3);
    expect(now.down!.carrierDbw - bare.down!.carrierDbw).toBeCloseTo(sum(t) + gas.down, 4);
    expect(now.down!.cn0DbHz - bare.down!.cn0DbHz).toBeCloseTo(sum(t) + gas.down + noise, 3);
    // 83.5256 with 1 dB and 150 K, then 0.9448 dB less path loss and 2.3956 dB less noise
    expect(now.down!.cn0DbHz).toBeCloseTo(86.8661, 3);
  });
  it('differs on the uplink by the same but the noise, with no feed loss: the power is given at the feed', () => {
    const t = terms(craft.uplink.frequencyHz);
    expect(now.up!.cn0DbHz - bare.up!.cn0DbHz).toBeCloseTo(sum(t) + gas.up, 4);
    expect(now.up!.cn0DbHz).toBeCloseTo(89.7486, 3);
  });
  it('takes the aperture gain from the dish description', () => {
    const f = craft.downlink.frequencyHz;
    expect(peakGainDbi(DISH, f)).toBeCloseTo(apertureGainDbi({ diameterM: DISH.diameterM, frequencyHz: f, efficiency: apertureEfficiency(DISH, f) }), 9);
  });
  it('charges jitter once, on top of the plain separation', () => {
    const p = rig({ azDeg: 10, elDeg: 41 }).budget();
    expect(p.pointingErrorDeg).toBeCloseTo(1, 9);
    const f = craft.downlink.frequencyHz;
    expect(now.down!.carrierDbw - p.down!.carrierDbw).toBeCloseTo(pointingLossDb(DISH, 1, f) - pointingLossDb(DISH, 0, f), 9);
  });
});

describe('gas, rain and noise over elevation', () => {
  /** The same range at every elevation, so only gas, rain and noise change. */
  const at = (elDeg: number, rainMmH = 0) => {
    const geo = { ...g, elDeg }; const r = rig(geo, () => rainMmH);
    return { ...r.budget(geo), noise: r.noise() };
  };
  /** P.676-13 Annex 1 at 2.245 and 2.067 GHz, 7.5 g/m3, sea level, computed with rftk from the published line data, dB. */
  const GAS = [[5, 0.38156, 0.37821], [10, 0.20081, 0.19908], [40, 0.05518, 0.05471], [90, 0.0355, 0.0352]] as const;
  const loss = (db: number) => 10 ** (-db / 10);
  /** Ground noise above the 5 K of the zenith, at the LNA input, K: the pattern summed point by point over the sphere, apart from the engine's rings. */
  const LOW_GROUND_K = { 5: 9.374, 10: 4.432, 40: 0.035, 90: 0 };

  it('charges the gas loss of each elevation once in each direction', () => {
    const zenith = at(90);
    for (const [el, down, up] of GAS) {
      const b = at(el);
      expect(zenith.down!.carrierDbw - b.down!.carrierDbw).toBeCloseTo(down - 0.0355, 4);
      expect(zenith.up!.carrierDbw - b.up!.carrierDbw).toBeCloseTo(up - 0.0352, 4);
    }
  });

  it('sums sky, spillover, feed and LNA once each at the LNA input', () => {
    // Sky: 275 K of air, and 2.725 K cosmic plus 0.90 K galactic behind it. Spillover 5 K. Feed 0.5 dB at 290 K. LNA 0.6 dB, and a 16 dB mixer behind its 40 dB.
    const galacticK = 290 * 10 ** ((52 - 23 * Math.log10(2245)) / 10); expect(galacticK).toBeCloseTo(0.90, 2);
    const lnaK = 290 * (10 ** 0.06 - 1) + (290 * (10 ** 1.6 - 1)) / 1e4;
    const systems = GAS.map(([el, down]) => {
      const skyK = 275 * (1 - loss(down)) + (2.725 + galacticK) * loss(down);
      const systemK = (skyK + 5) * loss(0.5) + 290 * (1 - loss(0.5)) + lnaK;
      const { noise, down: link } = at(el);
      // The pattern picks up more ground at a low elevation than at the zenith.
      expect(noise.skyK).toBeCloseTo(skyK, 2); expect(noise.systemK).toBeCloseTo(systemK + LOW_GROUND_K[el], 2);
      expect(link!.carrierDbw - link!.cn0DbHz).toBeCloseTo(10 * Math.log10(1.380649e-23 * noise.systemK), 3);
      return systemK;
    });
    [103.66, 94.25, 86.37, 85.29].forEach((k, i) => expect(systems[i]).toBeCloseTo(k, 1));
  });

  it('loses more C/N0 to rain than its attenuation, by the noise the rain adds, and only on the downlink', () => {
    let last = Infinity;
    for (const [el] of GAS) {
      const dry = at(el); const wet = at(el, 25);
      const rainDb = dry.down!.carrierDbw - wet.down!.carrierDbw; const cn0Db = dry.down!.cn0DbHz - wet.down!.cn0DbHz;
      expect(rainDb).toBeGreaterThan(0); expect(rainDb).toBeLessThan(last); last = rainDb;
      // The part of the pattern that sees the ground does not see the rain.
      const rings = patternRings((offAxisDeg) => patternGainDbi(DISH, offAxisDeg, craft.downlink.frequencyHz));
      const seesSky = 1 - Math.max(0, groundFraction(rings, el) - groundFraction(rings, 90));
      const drySkyK = dry.noise.skyK; const addedK = (275 - drySkyK) * (1 - loss(rainDb)) * loss(0.5) * seesSky;
      expect(wet.noise.systemK - dry.noise.systemK).toBeCloseTo(addedK, 6);
      expect(cn0Db - rainDb).toBeCloseTo(10 * Math.log10(1 + addedK / dry.noise.systemK), 6); expect(cn0Db).toBeGreaterThan(2 * rainDb);
      const up = dry.up!.carrierDbw - wet.up!.carrierDbw;
      expect(up).toBeGreaterThan(0); expect(dry.up!.cn0DbHz - wet.up!.cn0DbHz).toBeCloseTo(up, 9);
    }
    // At 5 degrees, 25 mm/h: about 0.0032 dB/km (P.838-3, between its 2 and 2.5 GHz rows) over 45.9 km, of which the cell fills 0.345.
    const rain5 = at(5).down!.carrierDbw - at(5, 25).down!.carrierDbw;
    expect(rain5).toBeCloseTo(0.0032 * 45.9 * 0.345, 2);
  });

  it('asks for the rain at every budget', () => {
    let rain = 0; const { budget } = rig(g, () => rain);
    const cn0 = () => budget().down!.cn0DbHz;
    const dry = cn0(); rain = 25; expect(cn0()).toBeLessThan(dry); rain = 0; expect(cn0()).toBe(dry);
  });

  it('has no downlink while nothing can receive, and keeps the uplink', () => {
    const r = rig(); r.station.frontEnd.lnb.setPower(false); const off = r.budget();
    expect(off.down).toBeNull(); expect(off.hasSignal).toBe(false); expect(off.up!.cn0DbHz).toBe(at(40).up!.cn0DbHz);
  });

  it('closes both ways from 5 degrees up for a craft at 511 km that faces the Earth, also in rain', () => {
    const ranges = { 5: 2107, 10: 1722, 40: 757, 90: 511 };
    for (const [el, rangeKm] of Object.entries(ranges)) for (const rain of [0, 25]) {
      const nadirDeg = (Math.asin((6371 * Math.cos((Number(el) * Math.PI) / 180)) / 6882) * 180) / Math.PI;
      const geo: LinkGeometry = { ...g, elDeg: Number(el), rangeKm, toStationBody: [Math.sin((nadirDeg * Math.PI) / 180), 0, Math.cos((nadirDeg * Math.PI) / 180)] };
      const b = rig(geo, () => rain).budget(geo);
      expect(b.down!.marginDb).toBeGreaterThan(8); expect(b.up!.marginDb).toBeGreaterThan(20);
    }
  });

  it('charges no gas below 1 GHz, where the method ends', () => {
    const { station, budget } = rig();
    const b = budget(g, { ...craft, downlink: { ...craft.downlink, frequencyHz: 400e6 } });
    expect(Number.isFinite(b.down!.cn0DbHz)).toBe(true);
    // Only the cosmic and galactic background is left of the sky
    expect(station.systemNoise(400e6, 0).skyK).toBeCloseTo(2.725 + 290 * 10 ** ((52 - 23 * Math.log10(400)) / 10), 6);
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
    const r = rig(predict); const { from, to } = pass(); let worst = 0;
    for (let t = from; t < to; t += 1300) {
      r.to(t); const { dish } = r.budget(); const look = predict(t);
      const d2r = Math.PI / 180;
      const cos = Math.sin(dish.elDeg * d2r) * Math.sin(look.elDeg * d2r) + Math.cos(dish.elDeg * d2r) * Math.cos(look.elDeg * d2r) * Math.cos((dish.azDeg - look.azDeg) * d2r);
      worst = Math.max(worst, Math.acos(Math.min(1, cos)) / d2r);
    }
    expect(worst).toBeLessThan(0.1);
  });
});
