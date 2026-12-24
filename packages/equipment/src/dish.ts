// What a reflector antenna does to a signal, from its description alone. The formulas are rftk's.
import {
  apertureGainDbi,
  axialRatioFromOppositeHandLossDb,
  blockageEfficiency,
  circularPolarizationLossDb,
  dishMainLobeEdgeDeg,
  dishPatternGainDbi,
  firstSidelobeLevelDbi,
  halfPowerBeamwidthDeg,
  linearOnCircularLossDb,
  linearPolarizationLossWithXpdDb,
  ruzeEfficiency,
  scaleLineLossDb,
  wavelengthM,
} from 'rftk';
import type { DishConfig } from './antenna-config';
import { dbToLinearPower, linearPowerToDb } from './db';
import type { RfCarrier } from './units';

export type Handedness = 'LHCP' | 'RHCP';

export function isDishFrequencyInRange(config: DishConfig, frequencyHz: number): boolean {
  return (frequencyHz >= config.minRxHz && frequencyHz <= config.maxRxHz) || (frequencyHz >= config.minTxHz && frequencyHz <= config.maxTxHz);
}

/** The frequency pointing and readouts are quoted at: the beacon when it is in the receive band, else midband. */
export function dishReferenceHz(config: DishConfig, beaconHz?: number): number {
  return beaconHz !== undefined && beaconHz >= config.minRxHz && beaconHz <= config.maxRxHz ? beaconHz : (config.minRxHz + config.maxRxHz) / 2;
}

/** Illumination efficiency times the surface (Ruze) and blockage efficiencies. */
export function apertureEfficiency(config: DishConfig, frequencyHz: number): number {
  const base = Math.max(0.01, Math.min(0.95, config.efficiency));
  const surface = ruzeEfficiency({ surfaceRmsM: config.surfaceRmsM ?? 0, frequencyHz });
  const blocked = Math.max(0, Math.min(0.3, config.blockageFraction ?? 0));
  return base * surface * blockageEfficiency({ blockedAreaFraction: blocked });
}

/** Boresight gain at the aperture, ahead of the feed loss, dBi. */
export function peakGainDbi(config: DishConfig, frequencyHz: number): number {
  return apertureGainDbi({ diameterM: config.diameterM, frequencyHz, efficiency: apertureEfficiency(config, frequencyHz) });
}

export function beamwidthDeg(config: DishConfig, frequencyHz: number): number {
  return halfPowerBeamwidthDeg({ diameterM: config.diameterM, frequencyHz, kFactorDeg: config.kBeamDeg ?? 70 });
}

export function feedLossDb(config: DishConfig, frequencyHz: number): number {
  const m = config.feedLossModel;
  if (!m) return config.feedLossDb;
  // rftk needs a positive frequency; at none only the constant part is left
  if (!(frequencyHz > 0)) return m.a;
  return m.a + scaleLineLossDb({ frequencyHz, referenceFrequencyHz: 1e9, referenceConductorLossDb: m.b, referenceDielectricLossDb: m.c });
}

function firstSidelobeDbi(config: DishConfig, frequencyHz: number): number {
  // A dish smaller than a wavelength has no sidelobe plateau
  return config.diameterM >= wavelengthM(frequencyHz) ? firstSidelobeLevelDbi({ diameterM: config.diameterM, frequencyHz }) : 2;
}

/** A beam whose peak or width differs from the dish's own, for example an array scanned off broadside */
export interface DishBeam {
  peakGainDbi?: number;
  beamwidthDeg?: number;
}

/** Gain `offAxisDeg` off boresight: main lobe, first sidelobe plateau, then the ITU-R envelope, dBi. */
export function patternGainDbi(
  config: DishConfig,
  offAxisDeg: number,
  frequencyHz: number,
  beam: DishBeam = {},
): number {
  const envelope = config.patternModel ?? (config.diameterM / wavelengthM(frequencyHz) > 50 ? 'S580' : 'S465');
  return dishPatternGainDbi({
    peakGainDbi: beam.peakGainDbi ?? peakGainDbi(config, frequencyHz),
    // The envelope needs a positive angle
    offAxisDeg: offAxisDeg === 0 ? 0 : Math.max(1e-3, offAxisDeg),
    beamwidthDeg: beam.beamwidthDeg ?? beamwidthDeg(config, frequencyHz),
    diameterM: config.diameterM,
    frequencyHz,
    envelope: envelope === 'S580' ? 's580' : 's465',
  });
}

/** Where the main lobe meets the first sidelobe plateau, degrees off axis. */
export function mainLobeEdgeDeg(config: DishConfig, frequencyHz: number, beam: DishBeam = {}): number {
  const peak = beam.peakGainDbi ?? peakGainDbi(config, frequencyHz);
  return dishMainLobeEdgeDeg({
    peakGainDbi: peak,
    firstSidelobeDbi: Math.min(firstSidelobeDbi(config, frequencyHz), peak - 3),
    beamwidthDeg: beam.beamwidthDeg ?? beamwidthDeg(config, frequencyHz),
  });
}

/**
 * The off-axis angle the pattern sees: the angle from boresight to the target, combined in quadrature with the wind
 * de-pointing and the servo jitter, whose directions are random.
 */
export function effectiveOffAxisDeg(config: DishConfig, offAxisDeg: number, windDePointingDeg = 0): number {
  return Math.hypot(offAxisDeg, windDePointingDeg, config.pointingSigmaDeg ?? 0);
}

/** Gain lost to pointing, dB: boresight gain less the pattern gain at the effective off-axis angle. */
export function pointingLossDb(config: DishConfig, offAxisDeg: number, frequencyHz: number, windDePointingDeg = 0): number {
  const theta = effectiveOffAxisDeg(config, offAxisDeg, windDePointingDeg);
  return peakGainDbi(config, frequencyHz) - patternGainDbi(config, theta, frequencyHz);
}

/**
 * Polarization mismatch, dB. `skewDeg` is the angle between a linear carrier and the feed. `handedness` is the port in
 * use on a circular feed; undefined is a feed with a port for each hand. `rainXpdDb` is what rain leaves of the carrier's
 * discrimination. It adds, as power, to what reaches the port of the other hand, and costs the port of its own hand nothing here.
 */
export function polarizationMismatchDb(config: DishConfig, carrier: RfCarrier['polarization'], skewDeg: number, handedness?: Handedness, rainXpdDb?: number): number {
  const antennaCircular = config.polType === 'circular';
  const signalCircular = carrier === 'RHCP' || carrier === 'LHCP';
  if (antennaCircular && signalCircular) {
    const crossLossDb = config.circularCrossPolLossDb ?? config.xpdDb ?? 30;
    // A feed that rejects the other hand by 3 dB or less is in effect linear
    const axialRatio = crossLossDb > linearOnCircularLossDb() ? axialRatioFromOppositeHandLossDb(crossLossDb) : Number.POSITIVE_INFINITY;
    const isMatched = handedness === undefined || handedness === carrier;
    const lossDb = circularPolarizationLossDb({ axialRatio, hand: isMatched ? 'matched' : 'opposite' });
    return isMatched || rainXpdDb === undefined ? lossDb : Math.max(0, -linearPowerToDb(dbToLinearPower(-lossDb) + dbToLinearPower(-rainXpdDb)));
  }
  if (antennaCircular || signalCircular) return linearOnCircularLossDb();
  return linearPolarizationLossWithXpdDb({ skewDeg, xpdDb: config.xpdDb ?? 30 });
}

/** True for an H or V carrier on a linear feed. The OMT couples it from its angle, so the antenna charges nothing. */
export function isAngleCoupled(config: DishConfig, carrier: RfCarrier['polarization']): boolean {
  return (config.polType ?? 'linear') === 'linear' && (carrier === 'H' || carrier === 'V');
}
