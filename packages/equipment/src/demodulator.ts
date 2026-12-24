/**
 * One demodulator: it finds the carrier it is tuned to in the IF, measures it, and decides whether it has lock.
 *
 * Es/N0 decides the lock. It counts the noise in the symbol-rate bandwidth, the noise the carrier brought down from
 * the satellite, what the matched filter passes of other carriers, the converter, LO phase noise, and the IF filter
 * and notches. The host reads a demodulator as often as it wants: within one step every reading is the same.
 */

import {
  carrierToNoisePlusInterferenceDb,
  type DemodEqualizer,
  dbmToWatts,
  dbToPowerRatio,
  demodFilterDistortion,
  esN0DbFromCarrierPower,
  esN0PenaltyDb,
  interferencePowerInBandW,
  powerRatioToDb,
  raisedCosineSpectrum,
  wattsToDbm,
} from 'rftk';
import { type AdcReading, readAdc } from './adc';
import type { EquipmentContext } from './context';
import { bandpassPowerResponse } from './filter-response';
import { DEFAULT_IF_FILTER_ORDER } from './if-filter';
import { phaseNoiseSnrLimitDb } from './lo-reference';
import {
  acquisitionTimeS,
  DEGRADED_MARGIN_DB,
  DEGRADED_RECOVERY_MARGIN_DB,
  DVB_S2_ROLL_OFF,
  LOCK_HYSTERESIS_DB,
  type Modcod,
  modcodFor,
  raisedCosineIntegralHz,
  symbolRateHz,
} from './modcod';
import { type NotchConfig, notchSetResponse } from './notch-filter';
import type { FECType, IfCarrier, ModulationType } from './units';

/** A carrier below this C/N in its own bandwidth is not a carrier to the demodulator, dB. */
export const CARRIER_DETECT_CN_DB = -10;
/** Most gain of the tuner's own level control ahead of the converter, dB. It never attenuates. */
export const TUNER_AGC_RANGE_DB = 30;
/** Largest relative error of the set symbol rate. It covers a rounded bandwidth, not a wrong setting. */
const SYMBOL_RATE_TOLERANCE = 0.01;
/** Largest frequency correction in one step, Hz. */
const AFC_MAX_STEP_HZ = 200;
/** Offsets below this count as centered, Hz. */
const AFC_DEADBAND_HZ = 10;
const MAX_CACHED_DISTORTIONS = 256;

export interface DemodulatorConfig {
  /** Names the random stream. Unique in the session. */
  id: string;
  /** Satellite modems have an adaptive equalizer ('mmse', the default). Simple software receivers have none. */
  equalizer?: DemodEqualizer;
}

export interface DemodulatorTuning {
  centerHz: number;
  bandwidthHz: number;
  modulation: ModulationType;
  fec: FECType;
}

/** What reaches the demodulator from the receive chain. */
export interface DemodulatorInput {
  isPowered: boolean;
  /** Every carrier at the demodulator's input. */
  carriers: readonly IfCarrier[];
  /** Receive noise at the same point in a bandwidth, chain gain counted, dBm. */
  noiseDbm(bandwidthHz: number): number;
  /** Channel level the tuner's level control aims for, dBm. Default -30. */
  driveTargetDbm?: number;
  /** The IF filter ahead. Null or missing: none. `centerHz` missing: centered on the carrier. */
  filter?: { centerHz?: number; bandwidthHz: number; order?: number } | null;
  /** The notches that are on. */
  notches?: readonly NotchConfig[];
}

/** The numbers of a carrier the demodulator is on. */
export interface CarrierReading {
  signalId: string;
  modulation: ModulationType;
  fec: FECType;
  powerDbm: number;
  /** Carrier center less the tuned center, Hz. */
  offsetHz: number;
  symbolRateHz: number;
  /** In the tuned bandwidth, interference counted, before the converter, dB. */
  cnDb: number;
  /** After the converter, phase noise and filters, dB. */
  effectiveCnDb: number;
  /** Always `cnDb` plus the tuned bandwidth in dB-Hz. */
  cn0DbHz: number;
  esN0Db: number;
  /** This decides the lock, dB. */
  effectiveEsN0Db: number;
  /** Noise plus interference in the tuned bandwidth, dBm. */
  noiseDbm: number;
  /** The same without interference, dBm. */
  thermalNoiseDbm: number;
  /** In the tuned bandwidth, dBm. Undefined: none. */
  interferenceDbm?: number;
  /** Other carriers in the tuned bandwidth. */
  interfererCount: number;
  adc: AdcReading;
  phaseNoisePenaltyDb: number;
  /** Cost of the IF filter and notches, dB. Negative is a gain. */
  filterDistortionDb: number;
  /** Bandwidth left after the IF filter, Hz. */
  bandwidthHz: number;
  /** The IF filter cuts into the carrier. The cost is in `filterDistortionDb` and the power. */
  isClipped: boolean;
  isModulationWrong: boolean;
  isFecWrong: boolean;
  /** The set symbol rate is higher ('wide') or lower ('narrow') than the carrier's. Such a carrier never locks. */
  symbolRateError?: 'wide' | 'narrow';
}

export interface DemodulatorReading {
  /** Null: no carrier in the tuned band. */
  carrier: CarrierReading | null;
  /** The tuned modulation and coding. Null: a pair no demodulator locks to. */
  modcod: Modcod | null;
  /** Infinite when `modcod` is null, dB. */
  requiredEsN0Db: number;
  /** Effective less required Es/N0, dB. Minus infinity without a carrier. */
  marginDb: number;
  lock: 'locked' | 'acquiring' | 'unlocked';
  /** Locked with little margin left. */
  isLowMargin: boolean;
}

/** The lock on the present tuning. A retune or a loss of power forgets it. */
export interface LockHistory {
  /** Run time at which the lock was lost, ms. Null while it holds. */
  lostAtMs: number | null;
  signalId: string;
}

interface LockTrack {
  signalId: string;
  isLocked: boolean;
  /** Run time spent above the acquisition threshold without lock, ms. */
  heldMs: number;
  /** Acquisition time drawn for this attempt, ms. */
  acquireMs: number;
  /** Run time of the last reading, ms. Null until the first carrier. */
  lastMs: number | null;
  isLowMargin: boolean;
  attempt: number;
}

export interface DemodulatorSnapshot {
  track: LockTrack;
  history: (LockHistory & { tuning: string }) | null;
}

const tuningKey = (t: DemodulatorTuning): string => `${t.centerHz}|${t.bandwidthHz}|${t.modulation}|${t.fec}`;
/** Copies of one carrier from several satellites differ only in a `#n` suffix. */
const baseId = (signalId: string): string => signalId.replace(/#\d+$/u, '');
const isSameCarrier = (a: string, b: string): boolean => a !== '' && b !== '' && baseId(a) === baseId(b);

export class Demodulator {
  private track: LockTrack;
  private history: DemodulatorSnapshot['history'] = null;
  /** Filter distortion by its inputs. It only saves time. */
  private readonly distortions = new Map<string, number>();

  constructor(
    private readonly context: EquipmentContext,
    /** Read at each use, so a host can change it. */
    private readonly config: DemodulatorConfig,
    saved?: DemodulatorSnapshot
  ) {
    this.track = { signalId: '', isLocked: false, heldMs: 0, acquireMs: 0, lastMs: null, isLowMargin: false, attempt: 0 };
    if (saved) this.restore(saved);
  }

  /** Measure the carrier in the tuned band and bring the lock up to the present run time. */
  update(input: DemodulatorInput, tuning: DemodulatorTuning): DemodulatorReading {
    const modcod = modcodFor(tuning.modulation, tuning.fec);
    const requiredEsN0Db = modcod?.thresholdEsN0Db ?? Number.POSITIVE_INFINITY;
    const carrier = this.measure(input, tuning);
    if (!carrier) {
      this.dropLock('');
      if (this.track.lastMs !== null) this.track.lastMs = this.context.clock.runMs();
      this.noteLock(input.isPowered, tuning, false, '');
      return { carrier, modcod, requiredEsN0Db, marginDb: Number.NEGATIVE_INFINITY, lock: 'unlocked', isLowMargin: false };
    }

    const marginDb = carrier.effectiveEsN0Db - requiredEsN0Db;
    const isCentered = Math.abs(carrier.offsetHz) <= tuning.bandwidthHz / 2;
    const isFormatRight = !carrier.isModulationWrong && !carrier.isFecWrong && !carrier.symbolRateError;
    const canAcquire = input.isPowered && isFormatRight && isCentered && modcod !== null;
    this.runLock(carrier.signalId, canAcquire, marginDb, carrier.symbolRateHz);
    this.noteLock(input.isPowered, tuning, this.track.isLocked, carrier.signalId);
    // Above the line it reads as acquiring from the first reading, when no time has passed yet.
    const isAcquiring = this.track.heldMs > 0 || (canAcquire && marginDb >= LOCK_HYSTERESIS_DB);
    return {
      carrier, modcod, requiredEsN0Db, marginDb,
      lock: this.track.isLocked ? 'locked' : isAcquiring ? 'acquiring' : 'unlocked',
      isLowMargin: this.track.isLocked && this.track.isLowMargin,
    };
  }

  /** The lock on this tuning, or null when there was none. Call `update` first. */
  lockHistory(isPowered: boolean, tuning: DemodulatorTuning): LockHistory | null {
    if (!isPowered || this.history?.tuning !== tuningKey(tuning)) this.history = null;
    return this.history && { lostAtMs: this.history.lostAtMs, signalId: this.history.signalId };
  }

  /** How far automatic frequency control moves the tuning in one step, Hz. Zero when the carrier is centered or absent. */
  static afcStepHz(reading: DemodulatorReading): number {
    const offsetHz = reading.carrier?.offsetHz ?? 0;
    return Math.abs(offsetHz) < AFC_DEADBAND_HZ ? 0 : Math.max(-AFC_MAX_STEP_HZ, Math.min(AFC_MAX_STEP_HZ, offsetHz));
  }

  /** The remembered lock belongs to this tuning. */
  isHistoryOf(tuning: DemodulatorTuning): boolean {
    return this.history?.tuning === tuningKey(tuning);
  }

  /** Frequency control moved the tuning. That is not a retune, so the lock history stays. */
  followTuning(tuning: DemodulatorTuning): void {
    if (this.history) this.history.tuning = tuningKey(tuning);
  }

  snapshot(): DemodulatorSnapshot { return structuredClone({ track: this.track, history: this.history }); }
  restore(saved: DemodulatorSnapshot): void {
    const { track, history } = structuredClone(saved);
    this.track = track;
    this.history = history;
  }

  private measure(input: DemodulatorInput, tuning: DemodulatorTuning): CarrierReading | null {
    const { carriers } = input;
    const { centerHz, bandwidthHz } = tuning;
    const lowHz = centerHz - bandwidthHz / 2; const highHz = centerHz + bandwidthHz / 2;
    const inBand = carriers.filter((c) => clearsNoise(c, input) && c.bandwidth <= bandwidthHz
      && c.frequency + c.bandwidth / 2 >= lowHz && c.frequency - c.bandwidth / 2 <= highHz);
    if (!inBand.length) return null;

    // The widest carrier, of those with the right labels when there are any: a narrow interferer is never the payload.
    const labeled = inBand.filter((c) => c.modulation === tuning.modulation && c.fec === tuning.fec);
    const target = (labeled.length ? labeled : inBand).reduce((a, b) => (b.bandwidth > a.bandwidth || (b.bandwidth === a.bandwidth && b.power > a.power) ? b : a));
    const powerDbm: number = target.power;
    const others = carriers.filter((c) => c !== target);

    // In the tuned bandwidth. The noise the carrier brought from the satellite stays at C/N0_up below it.
    const upstreamMwHz = upstreamNoiseMwHz(target);
    const thermalNoiseDbm = input.noiseDbm(bandwidthHz);
    const thermalMw = dbToPowerRatio(thermalNoiseDbm) + upstreamMwHz * bandwidthHz;
    const interferenceW = powerInBandW(others.filter((c) => c.bandwidth >= 0), centerHz, bandwidthHz);
    const interferenceDbm = interferenceW > 0 ? wattsToDbm(interferenceW) : Number.NEGATIVE_INFINITY;
    const interferenceMw = interferenceW > 0 ? dbToPowerRatio(interferenceDbm) : 0;
    const noiseDbm = powerRatioToDb(thermalMw + interferenceMw);
    const cnDb = Number.isFinite(powerDbm) && thermalMw + interferenceMw > 0
      ? carrierToNoisePlusInterferenceDb({ carrierW: dbmToWatts(powerDbm), noiseW: thermalMw / 1000, interferenceW: [interferenceMw / 1000] })
      : powerDbm - noiseDbm;
    const cn0DbHz = powerDbm - powerRatioToDb(dbToPowerRatio(input.noiseDbm(1)) + upstreamMwHz + interferenceMw / bandwidthHz);

    // In the matched filter. A clipped carrier loses power but keeps the symbol rate it was sent with.
    const symbolRate = symbolRateHz(target.occupiedBandwidth ?? target.bandwidth, DVB_S2_ROLL_OFF);
    const matchedMwHz = (dbToPowerRatio(input.noiseDbm(symbolRate)) + upstreamMwHz * symbolRate + matchedInterferenceMw(target, others, symbolRate)) / symbolRate;
    const esN0Db = symbolRate > 0
      ? esN0DbFromCarrierPower({ carrierPowerDbw: powerDbm - 30, noiseDensityDbwPerHz: powerRatioToDb(matchedMwHz) - 30, symbolRateHz: symbolRate })
      : Number.NEGATIVE_INFINITY;

    // The tuner lifts the whole channel toward the converter's level, within its range.
    const channelDbm = powerRatioToDb(thermalMw + powerInBandW(carriers, (lowHz + highHz) / 2, highHz - lowHz) * 1000);
    const tunerGainDb = Math.min(TUNER_AGC_RANGE_DB, Math.max(0, (input.driveTargetDbm ?? -30) - channelDbm));
    const adc = readAdc(channelDbm + tunerGainDb, { powerDbm: powerDbm + tunerGainDb, esN0Db, symbolRateHz: symbolRate });
    const phaseNoisePenaltyDb = phaseNoiseLossDb(esN0Db - adc.penaltyDb, target.phaseNoiseDbcHz, symbolRate);
    const filterDistortionDb = this.filterDistortionDb(input, target, symbolRate, esN0Db);
    const lossDb = (valueDb: number) => valueDb - adc.penaltyDb - phaseNoisePenaltyDb - filterDistortionDb;

    const rateRatio = symbolRate > 0 ? symbolRateHz(bandwidthHz, DVB_S2_ROLL_OFF) / symbolRate : 1;
    const symbolRateError = rateRatio > 1 + SYMBOL_RATE_TOLERANCE ? 'wide' : rateRatio < 1 - SYMBOL_RATE_TOLERANCE ? 'narrow' : undefined;
    return {
      signalId: target.signalId, modulation: target.modulation, fec: target.fec,
      powerDbm, offsetHz: target.frequency - centerHz, symbolRateHz: symbolRate,
      cnDb, effectiveCnDb: lossDb(cnDb), cn0DbHz, esN0Db, effectiveEsN0Db: lossDb(esN0Db),
      noiseDbm, thermalNoiseDbm, ...(interferenceW > 0 && { interferenceDbm }), interfererCount: inBand.length - 1,
      adc, phaseNoisePenaltyDb, filterDistortionDb,
      bandwidthHz: target.bandwidth, isClipped: target.bandwidth < (target.occupiedBandwidth ?? target.bandwidth),
      isModulationWrong: target.modulation !== tuning.modulation, isFecWrong: target.fec !== tuning.fec,
      ...(symbolRateError && { symbolRateError }),
    };
  }

  /**
   * Es/N0 the IF filter and the notches cost at the decision point, dB. The chain has already taken the filters'
   * transmission off the carrier without lowering the noise, so that is undone first to get the unfiltered Es/N0.
   */
  private filterDistortionDb(input: DemodulatorInput, target: IfCarrier, symbolRate: number, esN0Db: number): number {
    const { filter } = input;
    if (!filter || !(symbolRate > 0) || !Number.isFinite(esN0Db)) return 0;
    const notches = input.notches ?? [];
    const equalizer = this.config.equalizer ?? 'mmse';
    const centerHz = filter.centerHz ?? target.frequency;
    const order = filter.order ?? DEFAULT_IF_FILTER_ORDER;
    const key = `${equalizer}|${target.frequency}|${symbolRate}|${filter.bandwidthHz}|${centerHz}|${order}|${JSON.stringify(notches)}|${esN0Db.toFixed(2)}`;
    const known = this.distortions.get(key);
    if (known !== undefined) return known;

    const bandpass = bandpassPowerResponse(centerHz, filter.bandwidthHz, order);
    const notch = notches.length ? notchSetResponse(notches) : null;
    const powerResponse = (offsetHz: number): number => {
      const f = target.frequency + offsetHz;
      return Math.max(0, notch ? bandpass(f) * notch(f) : bandpass(f));
    };
    const common = { powerResponse, symbolRateHz: symbolRate, rollOff: DVB_S2_ROLL_OFF };
    const unit = demodFilterDistortion({ ...common, esN0Linear: 1, equalizer: 'none' });
    const { snrLinear } = demodFilterDistortion({ ...common, esN0Linear: dbToPowerRatio(esN0Db) / Math.max(unit.noiseRel, 1e-30), equalizer });
    const costDb = snrLinear > 0 ? esN0Db - (snrLinear === Number.POSITIVE_INFINITY ? snrLinear : powerRatioToDb(snrLinear)) : 200;
    if (this.distortions.size > MAX_CACHED_DISTORTIONS) this.distortions.clear();
    this.distortions.set(key, costDb);
    return costDb;
  }

  private dropLock(signalId = this.track.signalId): void {
    Object.assign(this.track, { signalId, isLocked: false, heldMs: 0, isLowMargin: false });
  }

  private runLock(signalId: string, canAcquire: boolean, marginDb: number, symbolRate: number): void {
    const { track } = this;
    const now = this.context.clock.runMs();
    // A host can start its run time again.
    const elapsedMs = Math.max(0, now - (track.lastMs ?? now));
    track.lastMs = now;

    // The same carrier can change its suffix when another copy of it appears. The lock holds.
    if (isSameCarrier(track.signalId, signalId)) track.signalId = signalId;
    if (track.signalId !== signalId) {
      this.dropLock(signalId);
      this.drawAcquisition(symbolRate);
    }
    if (!canAcquire) { this.dropLock(); return; }

    if (track.isLocked && marginDb < -LOCK_HYSTERESIS_DB) {
      this.dropLock();
      this.drawAcquisition(symbolRate);
    } else if (!track.isLocked) {
      track.heldMs = marginDb >= LOCK_HYSTERESIS_DB ? track.heldMs + elapsedMs : 0;
      if (marginDb >= LOCK_HYSTERESIS_DB && track.heldMs >= track.acquireMs) track.isLocked = true;
    }
    if (track.isLocked && marginDb < DEGRADED_MARGIN_DB) track.isLowMargin = true;
    else if (marginDb >= DEGRADED_RECOVERY_MARGIN_DB) track.isLowMargin = false;
  }

  private drawAcquisition(symbolRate: number): void {
    const { track } = this;
    const draw = this.context.random(`rx-acquire:${this.config.id}:${track.signalId}:${track.attempt++}`).next();
    track.acquireMs = acquisitionTimeS(symbolRate, draw) * 1000;
  }

  private noteLock(isPowered: boolean, tuning: DemodulatorTuning, isLocked: boolean, signalId: string): void {
    const key = tuningKey(tuning);
    if (!isPowered) this.history = null;
    else if (isLocked) this.history = { lostAtMs: null, signalId, tuning: key };
    else if (this.history?.tuning !== key) this.history = null;
    else this.history.lostAtMs ??= this.context.clock.runMs();
  }
}

function clearsNoise(c: IfCarrier, input: DemodulatorInput): boolean {
  // A pure tone has no bandwidth to compare noise in.
  return !(c.bandwidth > 0) || c.power - input.noiseDbm(c.bandwidth) >= CARRIER_DETECT_CN_DB;
}

/** Noise density a relayed carrier brought down from its satellite, at the carrier's present level, mW/Hz. */
function upstreamNoiseMwHz(c: IfCarrier): number {
  const cn0DbHz = c.upstreamCn0DbHz;
  return cn0DbHz === undefined || cn0DbHz === Number.POSITIVE_INFINITY ? 0 : dbToPowerRatio(c.power - cn0DbHz);
}

/** Power of the carriers inside a band, by overlap, W. A tone counts in full when it is inside. */
function powerInBandW(carriers: readonly IfCarrier[], centerHz: number, bandwidthHz: number): number {
  let totalW = 0;
  for (const c of carriers) {
    totalW += interferencePowerInBandW({
      interfererPowerW: dbmToWatts(c.power),
      interferer: { centerHz: c.frequency, bandwidthHz: Math.max(0, c.bandwidth) },
      receiver: { centerHz, bandwidthHz },
    });
  }
  return totalW;
}

/** What the carrier's root-raised-cosine matched filter passes of the others, each with a flat spectrum, mW. */
function matchedInterferenceMw(target: IfCarrier, others: readonly IfCarrier[], symbolRate: number): number {
  let totalMw = 0;
  for (const c of others) {
    const offsetHz = c.frequency - target.frequency;
    if (c.bandwidth === 0) totalMw += dbToPowerRatio(c.power) * raisedCosineSpectrum({ offsetHz, symbolRateHz: symbolRate, rollOff: DVB_S2_ROLL_OFF });
    else if (c.bandwidth > 0) {
      totalMw += (dbToPowerRatio(c.power) / c.bandwidth) * raisedCosineIntegralHz(offsetHz - c.bandwidth / 2, offsetHz + c.bandwidth / 2, symbolRate, DVB_S2_ROLL_OFF);
    }
  }
  return totalMw;
}

/** Es/N0 lost to LO phase noise the carrier recovery cannot follow, dB. */
function phaseNoiseLossDb(esN0Db: number, phaseNoiseDbcHz: number | undefined, symbolRate: number): number {
  if (phaseNoiseDbcHz === undefined || !Number.isFinite(esN0Db)) return 0;
  const limitDb = phaseNoiseSnrLimitDb(phaseNoiseDbcHz, symbolRate);
  return Number.isFinite(limitDb) ? esN0PenaltyDb({ esN0Db, distortionSnrDb: [limitDb] }) : 0;
}
