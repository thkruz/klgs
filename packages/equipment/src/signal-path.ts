/**
 * Gain, loss and external noise at each tap point, as pure functions of module state.
 *
 * Receive carrier powers and noise are referred to the LNA input. Noise ahead of the LNA is the antenna's share
 * (plus excess feed loss); from the LNA on it is the whole system temperature. Gains up to a tap are reported apart
 * from the noise, so that each is applied once.
 */

import { dbToPowerRatio } from 'rftk';
import { dbToLinearPower } from './db';
import { lossNoiseAtOutputK, noiseFigureToK, T0_K, thermalNoiseDbm } from './noise';
import { TapPoint } from './tap-points';

/** Noise figure assumed for the receiver while the LNB is not running, dB. */
export const DEFAULT_FALLBACK_NOISE_FIGURE_DB = 1.0;
/** Stands in for the transmit chain's own noise, which is not modelled, K. */
const TX_NOISE_K = 290;

export interface SignalPathState {
  /** Null when no antenna is connected (a bench set-up). */
  antenna: null | {
    isPowered: boolean;
    /** Antenna noise referred to the LNA input, K: sky, rain, spillover, sun and feed. No receiver noise. */
    noiseAtLnaK: number;
    fallbackReceiverNoiseFigureDb?: number;
  };
  omt: { isPowered: boolean; insertionLossDb: number; excessRxInsertionLossDb: number };
  lnb: { isPowered: boolean; isLivePowered: boolean; gainDb: number; noiseTemperatureK: number };
  filter: { isPowered: boolean; bandwidthMHz: number; insertionLossDb: number };
  agc: { isBypassed: boolean; currentGainDb: number };
  buc: { gainDb: number };
  hpa: { gainDb: number };
  cables: { bucToHpaDb: number; hpaToFeedDb: number };
}

/** Antenna noise alone at the LNA input, K. Loss above the OMT's built value attenuates it and adds its own. */
export function antennaNoiseAtLnaK(path: SignalPathState): number {
  const antennaK = path.antenna?.noiseAtLnaK ?? 0;
  const excessDb = path.omt.excessRxInsertionLossDb;
  if (!(excessDb > 0)) return antennaK;
  // An infinite loss passes nothing and leaves only the noise it adds. rftk rejects it.
  if (excessDb === Number.POSITIVE_INFINITY) return T0_K;
  return antennaK * dbToPowerRatio(-excessDb) + lossNoiseAtOutputK(excessDb);
}

/** System noise temperature at the LNA input, K. Without an antenna it is the LNB's own. */
export function systemNoiseK(path: SignalPathState): number {
  const { antenna, lnb } = path;
  if (!antenna) return lnb.noiseTemperatureK;
  const receiverK = lnb.isLivePowered
    ? lnb.noiseTemperatureK
    : noiseFigureToK(antenna.fallbackReceiverNoiseFigureDb ?? DEFAULT_FALLBACK_NOISE_FIGURE_DB);
  return Math.max(0, receiverK) + antennaNoiseAtLnaK(path);
}

export function agcGainDb(path: SignalPathState): number {
  return path.agc.isBypassed ? 0 : path.agc.currentGainDb;
}

/** LNB gain less the IF filter's insertion loss: the gain ahead of the AGC. */
export function preAgcGainDb(path: SignalPathState): number {
  return path.lnb.gainDb - path.filter.insertionLossDb;
}

export function totalRxGainDb(path: SignalPathState): number {
  return preAgcGainDb(path) + agcGainDb(path);
}

/** Noise in the IF filter's bandwidth ahead of the AGC, dBm. */
export function preAgcNoiseDbm(path: SignalPathState): number {
  if (!path.filter.isPowered) return Number.NEGATIVE_INFINITY;
  return thermalNoiseDbm(systemNoiseK(path), path.filter.bandwidthMHz * 1e6) + preAgcGainDb(path);
}

/** The same in mW, as the AGC takes it. */
export function preAgcNoiseMw(path: SignalPathState): number {
  const dbm = preAgcNoiseDbm(path);
  return Number.isFinite(dbm) ? dbToLinearPower(dbm) : 0;
}

/** Noise in the IF filter's bandwidth after the AGC, dBm. */
export function externalNoiseDbm(path: SignalPathState): number {
  return preAgcNoiseDbm(path) + agcGainDb(path);
}

/** Noise on the line at a tap over `bandwidthHz`, dBm, without the gain up to the tap (add `gainToTapDb`). */
export function noiseAtTapDbm(path: SignalPathState, tapPoint: TapPoint, bandwidthHz: number): number {
  switch (tapPoint) {
    case TapPoint.RX_RF_PRE_OMT:
    case TapPoint.RX_RF_POST_OMT:
      return thermalNoiseDbm(antennaNoiseAtLnaK(path), bandwidthHz);
    case TapPoint.RX_RF_POST_LNA:
      return thermalNoiseDbm(systemNoiseK(path), bandwidthHz);
    case TapPoint.RX_IF:
      return path.filter.isPowered ? thermalNoiseDbm(systemNoiseK(path), bandwidthHz) : Number.NEGATIVE_INFINITY;
    default:
      return thermalNoiseDbm(TX_NOISE_K, bandwidthHz);
  }
}

/**
 * Cumulative gain to a tap, dB. -Infinity on receive when something ahead of the tap has no power. The OMT's built
 * loss is part of the antenna's feed loss and its excess is already on the carriers, so it is not counted here.
 */
export function gainToTapDb(path: SignalPathState, tapPoint: TapPoint): number {
  const { antenna, omt, lnb, filter, buc, hpa, cables } = path;
  const isAntennaUp = antenna?.isPowered === true;
  const dead = Number.NEGATIVE_INFINITY;
  switch (tapPoint) {
    case TapPoint.RX_RF_PRE_OMT:
      return isAntennaUp ? 0 : dead;
    case TapPoint.RX_RF_POST_OMT:
      return isAntennaUp && omt.isPowered ? 0 : dead;
    case TapPoint.RX_RF_POST_LNA:
      return isAntennaUp && omt.isPowered && lnb.isPowered ? lnb.gainDb : dead;
    case TapPoint.RX_IF:
      return isAntennaUp && omt.isPowered && lnb.isPowered && filter.isPowered ? totalRxGainDb(path) : dead;
    case TapPoint.TX_RF_POST_BUC:
      return buc.gainDb;
    case TapPoint.TX_RF_POST_HPA:
      return buc.gainDb + hpa.gainDb - cables.bucToHpaDb;
    case TapPoint.TX_RF_POST_OMT:
      return buc.gainDb + hpa.gainDb - cables.bucToHpaDb - cables.hpaToFeedDb - omt.insertionLossDb;
    default:
      return 0;
  }
}
