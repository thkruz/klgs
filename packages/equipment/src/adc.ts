/**
 * The converter at the input of a demodulator. It samples every carrier in the channel plus the noise. Too high a
 * level clips and adds distortion. Too low a level lets the fixed quantization noise into the carrier.
 */

import { adcClippingSdrLinear, adcQuantizationSnrInBandDb, dbToPowerRatio, esN0PenaltyDb, powerRatioToDb } from 'rftk';

export interface AdcConfig {
  /** Level of the whole channel the drive aims for, dBFS. */
  targetLevelDbfs: number;
  /** Above this the clip indicator lights: peaks reach full scale. */
  clipThresholdDbfs: number;
  /** Below this the level reads low. An advisory only: the penalty is computed. */
  quantizationThresholdDbfs: number;
  /** Level of a full-scale sine, dBm. */
  fullScaleDbm: number;
  /** Effective number of bits. Sets the quantization noise. */
  effectiveBits: number;
  /** Quantization noise spreads over half of this. */
  sampleRateHz: number;
}

/**
 * Eight effective bits at 200 Msps, the class of converter in an L-band satellite demodulator, not one product. At the
 * AGC's usual -30 dBm the drive is -8 dBFS and the penalties are close to zero.
 */
export const DEFAULT_ADC_CONFIG: AdcConfig = {
  targetLevelDbfs: -8,
  clipThresholdDbfs: -2,
  quantizationThresholdDbfs: -20,
  fullScaleDbm: -22,
  effectiveBits: 8,
  sampleRateHz: 200e6,
};

export type AdcStatus = 'optimal' | 'clipping' | 'low-level' | 'severe-clipping' | 'severe-low';

export interface AdcReading {
  /** Level of the whole channel, dBFS. */
  levelDbfs: number;
  /** Es/N0 the carrier loses to both terms together, dB. */
  penaltyDb: number;
  clipPenaltyDb: number;
  quantizationPenaltyDb: number;
  /** Carrier to quantization noise in the symbol-rate bandwidth, dB. */
  quantizationSnrDb: number;
  /** Channel to clipping distortion, dB. */
  clipSdrDb: number;
  status: AdcStatus;
}

/** The carrier being demodulated, for its share of the quantization noise. */
export interface AdcCarrier {
  /** At the converter, same reference as the channel level. */
  powerDbm: number;
  /** Before the converter. */
  esN0Db: number;
  symbolRateHz: number;
}

/** Penalty at which a status is a warning, and at which it is severe, dB. */
const PENALTY_WARN_DB = 0.5;
const PENALTY_SEVERE_DB = 3;
/** The status is graded for a carrier that is the whole channel, with this Es/N0 and symbol rate. */
const REFERENCE_ES_N0_DB = 15;
const REFERENCE_SYMBOL_RATE_HZ = 30e6;

/** Signal to distortion ratio of a Gaussian channel clipped at full scale, linear. */
export function clippingSdrLinear(levelDbfs: number): number {
  return adcClippingSdrLinear({ compositeLevelDbfs: levelDbfs });
}

/** Carrier to quantization noise in the carrier's symbol-rate bandwidth, linear. */
export function quantizationSnrLinear(carrierLevelDbfs: number, symbolRateHz: number, config: AdcConfig = DEFAULT_ADC_CONFIG): number {
  if (!(symbolRateHz > 0)) return Number.POSITIVE_INFINITY;
  // rftk refuses a symbol rate above half the sample rate. Such a carrier gets all of the noise.
  const inBandRateHz = Math.min(symbolRateHz, config.sampleRateHz / 2);
  return dbToPowerRatio(adcQuantizationSnrInBandDb({ carrierLevelDbfs, bits: config.effectiveBits, symbolRateHz: inBandRateHz, sampleRateHz: config.sampleRateHz }));
}

const toDb = (x: number): number => (Number.isFinite(x) ? powerRatioToDb(x) : Number.POSITIVE_INFINITY);

/** Es/N0 lost to independent distortion terms given as linear ratios, dB. Never negative. */
function penaltyDb(esN0Db: number, ...distortionSnr: number[]): number {
  const termsDb = distortionSnr.map(toDb);
  if (Number.isFinite(esN0Db) && distortionSnr.every((x) => !Number.isNaN(x)) && termsDb.every((d) => Number.isFinite(d) || d === Number.POSITIVE_INFINITY)) {
    return Math.max(0, esN0PenaltyDb({ esN0Db, distortionSnrDb: termsDb }));
  }
  // rftk refuses these inputs, so add the terms here.
  let inverse = 1 / (Number.isNaN(esN0Db) ? Number.NaN : dbToPowerRatio(esN0Db));
  for (const x of distortionSnr) inverse += 1 / x;
  return Math.max(0, esN0Db - toDb(1 / inverse));
}

/**
 * What the converter costs a carrier. Quantization noise and clipping distortion add to the carrier's own noise.
 * Without `carrier` the whole channel is taken as one carrier at 15 dB Es/N0 and 30 Msps.
 */
export function readAdc(channelDbm: number, carrier?: AdcCarrier, config: AdcConfig = DEFAULT_ADC_CONFIG): AdcReading {
  const levelDbfs = channelDbm - config.fullScaleDbm;
  const esN0Db = carrier?.esN0Db ?? REFERENCE_ES_N0_DB;
  const carrierLevelDbfs = levelDbfs + ((carrier?.powerDbm ?? channelDbm) - channelDbm);
  const quantization = quantizationSnrLinear(carrierLevelDbfs, carrier?.symbolRateHz ?? REFERENCE_SYMBOL_RATE_HZ, config);
  const clipping = clippingSdrLinear(levelDbfs);
  return {
    levelDbfs,
    penaltyDb: penaltyDb(esN0Db, quantization, clipping),
    clipPenaltyDb: penaltyDb(esN0Db, clipping),
    quantizationPenaltyDb: penaltyDb(esN0Db, quantization),
    quantizationSnrDb: toDb(quantization),
    clipSdrDb: toDb(clipping),
    status: adcStatusForLevel(levelDbfs, config),
  };
}

/**
 * The status depends on the level alone, so one level always reads the same. A very clean carrier can still have a
 * real penalty at a level that reads optimal.
 */
export function adcStatusForLevel(levelDbfs: number, config: AdcConfig = DEFAULT_ADC_CONFIG): AdcStatus {
  const clipPenaltyDb = penaltyDb(REFERENCE_ES_N0_DB, clippingSdrLinear(levelDbfs));
  const quantizationPenaltyDb = penaltyDb(REFERENCE_ES_N0_DB, quantizationSnrLinear(levelDbfs, REFERENCE_SYMBOL_RATE_HZ, config));
  if (clipPenaltyDb >= PENALTY_SEVERE_DB) return 'severe-clipping';
  if (clipPenaltyDb >= PENALTY_WARN_DB || levelDbfs > config.clipThresholdDbfs) return 'clipping';
  if (quantizationPenaltyDb >= PENALTY_SEVERE_DB) return 'severe-low';
  if (quantizationPenaltyDb >= PENALTY_WARN_DB) return 'low-level';
  return 'optimal';
}
