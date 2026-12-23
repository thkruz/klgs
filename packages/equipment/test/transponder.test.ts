import { describe, expect, it } from 'vitest';
import {
  combineCn0DbHz, fluxToIsoPowerDbm, isoPowerToFluxDbwM2, operateTransponder, type TransponderPhysics,
  transponderCarrierToIm3Db, transponderInputBackoffDb, transponderOutputBackoffDb,
} from '../src/index';

// A C-band uplink worked as in Maral and Bousquet, Satellite Communications Systems, chapter 5:
// 72 dBW from a station that sees a geostationary satellite 30 degrees up.
const UPLINK_HZ = 6e9;
const BANDWIDTH_HZ = 36e6;
const RANGE_M = 38_610e3;
const EIRP_DBW = 72;
const LOSS_DB = 20 * Math.log10((4 * Math.PI * RANGE_M * UPLINK_HZ) / 299_792_458);
const ISO_DBM = EIRP_DBW - LOSS_DB + 30;
const BOLTZMANN_DBW = 10 * Math.log10(1.380649e-23);

const PHYSICS: TransponderPhysics = { sfdDbwM2: -88, gOverTDbK: -2, satEirpDbw: 36, amplifier: 'twta', gainMode: 'fgm', alcOboDb: 3, alcRangeDb: 20 };

const operate = (isoPowersDbm: number[], physics: Partial<TransponderPhysics> = {}) =>
  operateTransponder({ ...PHYSICS, ...physics }, isoPowersDbm.map((isoPowerDbm, i) => ({ signalId: `c${i}`, isoPowerDbm, bandwidthHz: 10e6 })), UPLINK_HZ, BANDWIDTH_HZ);

describe('transponder uplink', () => {
  it('has C/N0 = EIRP - loss + G/T - k', () => {
    expect(operate([ISO_DBM]).carriers[0].cn0UpDbHz).toBeCloseTo(EIRP_DBW - LOSS_DB + PHYSICS.gOverTDbK - BOLTZMANN_DBW, 2);
  });

  it('has a flux density of EIRP - 10 log(4 pi d^2), and its back-off is measured from the SFD', () => {
    const fluxDbwM2 = EIRP_DBW - 10 * Math.log10(4 * Math.PI * RANGE_M ** 2);
    expect(isoPowerToFluxDbwM2(ISO_DBM, UPLINK_HZ)).toBeCloseTo(fluxDbwM2, 2);
    expect(Math.abs(operate([ISO_DBM]).iboDb - (PHYSICS.sfdDbwM2 - fluxDbwM2))).toBeLessThan(0.03);
  });

  it('is saturated by one carrier at the SFD', () => {
    const point = operate([fluxToIsoPowerDbm(PHYSICS.sfdDbwM2, UPLINK_HZ)], { gOverTDbK: 40 });
    expect(point.iboDb).toBeCloseTo(0, 2);
    expect(point.oboDb).toBeCloseTo(0, 2);
    expect(point.carriers[0].eirpDbm - 30).toBeCloseTo(PHYSICS.satEirpDbw, 2);
  });
});

describe('transponder amplifier', () => {
  it('follows the Saleh curve 4x / (1 + x)^2', () => {
    for (const iboDb of [3, 10, 30]) {
      const x = 10 ** (-iboDb / 10);
      expect(transponderOutputBackoffDb('twta', iboDb)).toBeCloseTo(-10 * Math.log10((4 * x) / (1 + x) ** 2), 2);
    }
    expect(transponderOutputBackoffDb('twta', -3)).toBeCloseTo(transponderOutputBackoffDb('twta', 3), 2);
  });

  it('finds the input back-off for an output back-off', () => {
    for (const amplifier of ['twta', 'sspa'] as const) {
      for (const oboDb of [0.5, 2, 6, 15]) {
        expect(transponderOutputBackoffDb(amplifier, transponderInputBackoffDb(amplifier, oboDb))).toBeCloseTo(oboDb, 2);
      }
    }
  });

  it('makes less intermodulation with more back-off, 2 dB for each dB', () => {
    expect(Math.abs((transponderCarrierToIm3Db('twta', 30) - transponderCarrierToIm3Db('twta', 20)) / 10 - 2)).toBeLessThan(0.1);
  });
});

describe('transponder output', () => {
  it('shares the output by input power, and only two carriers make intermodulation', () => {
    const { carriers: [a, b], oboDb, carrierToImDb } = operate([ISO_DBM, ISO_DBM - 6], { gOverTDbK: 40 });
    expect(a.eirpDbm - b.eirpDbm).toBeCloseTo(6, 2);
    expect(10 * Math.log10(10 ** (a.eirpDbm / 10) + 10 ** (b.eirpDbm / 10)) - 30).toBeCloseTo(PHYSICS.satEirpDbw - oboDb, 2);
    expect(Number.isFinite(carrierToImDb)).toBe(true);
    expect(operate([ISO_DBM]).carrierToImDb).toBe(Number.POSITIVE_INFINITY);
  });

  it('holds its level under automatic level control until the uplink fades past the range', () => {
    const alc = { gainMode: 'alc', gOverTDbK: 40 } as const;
    expect(operate([ISO_DBM], alc).oboDb).toBeCloseTo(3, 2);
    expect(operate([ISO_DBM - 10], alc).oboDb).toBeCloseTo(3, 2);
    expect(operate([ISO_DBM - 40], alc).oboDb).toBeGreaterThan(6);
    expect(operate([ISO_DBM - 10], { gOverTDbK: 40 }).oboDb).toBeGreaterThan(operate([ISO_DBM], { gOverTDbK: 40 }).oboDb + 5);
  });

  it('adds noise terms as powers', () => {
    expect(combineCn0DbHz(20, 15)).toBeCloseTo(13.81, 2);
    expect([combineCn0DbHz(), combineCn0DbHz(20, Number.NEGATIVE_INFINITY), combineCn0DbHz(20, Number.NaN)])
      .toEqual([Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN]);
  });
});
