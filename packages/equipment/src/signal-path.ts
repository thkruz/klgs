/**
 * Gain, loss and external noise at each tap point, as pure functions of module state.
 *
 * Receive carrier powers and noise are referred to the LNA input. Noise ahead of the LNA is the antenna's share
 * (plus excess feed loss); from the LNA on it is the whole system temperature. Gains up to a tap are reported apart
 * from the noise, so that each is applied once.
 */

import { dbToPowerRatio } from 'rftk';
import { dbToLinearPower } from './db';
import { transmissionLossDb } from './filter-response';
import { DIRECT_SAMPLING_PASSBAND_HIGH_HZ, DIRECT_SAMPLING_PASSBAND_LOW_HZ, LNB_IF_PASSBAND_HIGH_HZ, LNB_IF_PASSBAND_LOW_HZ, lnbPassbandPower } from './lnb';
import { lossNoiseAtOutputK, noiseFigureToK, T0_K, thermalNoiseDbm } from './noise';
import { type NotchConfig, notchSetResponse } from './notch-filter';
import { TapPoint } from './tap-points';

/** Noise figure assumed for the receiver while the LNB is not running, dB. */
export const DEFAULT_FALLBACK_NOISE_FIGURE_DB = 1.0;
/** Stands in for the transmit chain's own noise, which is not modelled, K. */
const TX_NOISE_K = 290;
/** Points across the noise band for the notch and passband average. */
const NOISE_BAND_POINTS = 960;

export interface SignalPathState {
  /** Null when no antenna is connected (a bench set-up). */
  antenna: null | {
    isPowered: boolean;
    /** Antenna noise referred to the LNA input, K: sky, rain, spillover, sun and feed. No receiver noise. */
    noiseAtLnaK: number;
    fallbackReceiverNoiseFigureDb?: number;
  };
  omt: { isPowered: boolean; insertionLossDb: number; excessRxInsertionLossDb: number };
  lnb: { isPowered: boolean; isLivePowered: boolean; gainDb: number; noiseTemperatureK: number; compressionDb?: number };
  filter: { isPowered: boolean; bandwidthMHz: number; insertionLossDb: number };
  /** `hasSupply` false: nothing leaves the AGC. */
  agc: { isBypassed: boolean; currentGainDb: number; hasSupply?: boolean };
  /** The receive IF is open ahead of this unit, so its input sees only the noise of a termination. */
  rxIfOpenBefore?: 'filter' | 'agc';
  buc: { gainDb: number };
  hpa: { gainDb: number };
  /** `rxIfDb` is every loss between the LNB and the IF filter. */
  cables: { bucToHpaDb: number; hpaToFeedDb: number; rxIfDb?: number };
  /** Where the filter's noise band sits in the IF, and what shapes it there. Left out when nothing places the band. */
  noiseBand?: { centreHz: number; isDirectSampling: boolean; notches: readonly NotchConfig[] };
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
  if (path.agc.hasSupply === false) return Number.NEGATIVE_INFINITY;
  return path.agc.isBypassed ? 0 : path.agc.currentGainDb;
}

/** LNB gain as compressed: every signal and the noise pay the compression. */
function lnaGainDb(path: SignalPathState): number {
  return path.lnb.gainDb - (path.lnb.compressionDb ?? 0);
}

/** The flat gain ahead of the AGC: LNB, IF cable and the IF filter's insertion loss. */
export function preAgcGainDb(path: SignalPathState): number {
  // The noise behind an open connector is stated at the AGC's input. A matched passive filter leaves it unchanged.
  if (path.rxIfOpenBefore) return 0;
  return lnaGainDb(path) - (path.cables.rxIfDb ?? 0) - path.filter.insertionLossDb;
}

/** What the LNB passband and the notches take off the noise in the filter's band, dB. */
export function noiseBandLossDb(path: SignalPathState): number {
  const band = path.noiseBand;
  const widthHz = path.filter.bandwidthMHz * 1e6;
  // Behind a break after the filters nothing shapes the noise, behind one before them only the notches do.
  if (!band || !(widthHz > 0) || path.rxIfOpenBefore === 'agc') return 0;
  const isOpen = path.rxIfOpenBefore === 'filter';
  const lowHz = band.isDirectSampling ? DIRECT_SAMPLING_PASSBAND_LOW_HZ : LNB_IF_PASSBAND_LOW_HZ;
  const highHz = band.isDirectSampling ? DIRECT_SAMPLING_PASSBAND_HIGH_HZ : LNB_IF_PASSBAND_HIGH_HZ;
  const active = band.notches.filter((n) => n.enabled);
  const startHz = band.centreHz - widthHz / 2;
  if (active.length === 0 && (isOpen || (startHz >= lowHz && startHz + widthHz <= highHz))) return 0;

  const notch = notchSetResponse(active);
  let sum = 0;
  for (let i = 0; i < NOISE_BAND_POINTS; i++) {
    const f = startHz + ((i + 0.5) / NOISE_BAND_POINTS) * widthHz;
    sum += (isOpen ? 1 : lnbPassbandPower(f, lowHz, highHz)) * notch(f);
  }
  return transmissionLossDb(sum / NOISE_BAND_POINTS);
}

export function totalRxGainDb(path: SignalPathState): number {
  return preAgcGainDb(path) + agcGainDb(path);
}

/**
 * Noise at the AGC's input when the receive IF is open ahead of it, dBm: thermal noise at 290 K. The amplifier's own
 * noise figure is not modeled, so this is the least a real one shows.
 */
function openIfNoiseDbm(path: SignalPathState, bandwidthHz: number): number {
  if (path.rxIfOpenBefore === 'filter' && !path.filter.isPowered) return Number.NEGATIVE_INFINITY;
  return thermalNoiseDbm(T0_K, bandwidthHz);
}

/** Noise in the IF filter's bandwidth ahead of the AGC, dBm. */
export function preAgcNoiseDbm(path: SignalPathState): number {
  if (path.rxIfOpenBefore) return openIfNoiseDbm(path, path.filter.bandwidthMHz * 1e6) - noiseBandLossDb(path);
  if (!path.filter.isPowered) return Number.NEGATIVE_INFINITY;
  // Switched off or without its supply, the LNB puts nothing on the IF line.
  if (!path.lnb.isLivePowered) return Number.NEGATIVE_INFINITY;
  return thermalNoiseDbm(systemNoiseK(path), path.filter.bandwidthMHz * 1e6) + preAgcGainDb(path) - noiseBandLossDb(path);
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
      if (path.rxIfOpenBefore) return openIfNoiseDbm(path, bandwidthHz);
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
      return isAntennaUp && omt.isPowered && lnb.isLivePowered ? lnaGainDb(path) : dead;
    case TapPoint.RX_IF:
      if (path.rxIfOpenBefore) return path.rxIfOpenBefore === 'agc' || filter.isPowered ? totalRxGainDb(path) : dead;
      return isAntennaUp && omt.isPowered && lnb.isLivePowered && filter.isPowered ? totalRxGainDb(path) : dead;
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
