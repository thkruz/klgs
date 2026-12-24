/**
 * HackRF One receive front-end profile. EXPERIMENTAL and PROVISIONAL: no HackRF One has been measured for it.
 *
 * Provenance: published documents only. Each number below names its document and section; each number that no document
 * supports is in `HACKRF_ONE_ESTIMATES` with its range. Levels carry about +/-10 dB (see `transceiverMaxGainDb`), so use
 * the model for how the controls act, not for absolute power. Receive only.
 *
 * Applies to hardware revisions r1 to r8 and r10 (MAX2837 transceiver). Revision r9 has a MAX2839 ([DOC] "List of Hardware
 * Revisions") and is not covered.
 *
 * What the maker states (ranges, steps, rates, filters, connections) is in `hackrf-one.json`. This file has how it behaves.
 *
 * Documents:
 * - [DOC] HackRF documentation, github.com/greatscottgadgets/hackrf at commit 6166455a, docs/source.
 * - [SCH] same commit, hardware/hackrf-one KiCad files, and the block diagram in docs/images (r1 to r8).
 * - [FW]  same commit, firmware/common and host/libhackrf/src.
 * - [XCVR] Maxim MAX2837 data sheet 19-0806 Rev 2, "AC Electrical Characteristics - Rx Mode" unless another is named.
 * - [ADC] Maxim MAX5864 data sheet 19-2915 Rev 1, "Electrical Characteristics".
 * - [MIX] RFMD RFFC5071/5072 data sheet DS110614, p. 2, 3 and 21 (mixer 2).
 * - [AMP] Avago MGA-81563 data sheet, p. 2, typical performance in 50 ohm.
 * - [SW3] Skyworks SKY13317-373LF data sheet 200914L; [SW2] SKY13453-385LF data sheet 202830G, table 3.
 * - [XTAL] Abracon ABM8 data sheet, "Options and Part Identification", for part ABM8-25.000MHZ-10-D1G-T.
 *
 * Signal path ([SCH] block diagram): antenna, optional RF amplifier, then below 2170 MHz a low-pass filter and mixer, from
 * 2170 to 2740 MHz straight through, above that a high-pass filter and mixer; then the direct-conversion transceiver at
 * 2.2 to 2.7 GHz (LNA, I/Q mixer, baseband filter, VGA) and one 8-bit converter each for I and Q.
 */
import type { ReceiverProfile } from 'rftk/rx-frontend';
import product from './hackrf-one.json';

const { radio } = product;
const [, LNA_STAGE, VGA_STAGE] = radio.gainStages.value;
const stepsOf = (s: { minDb?: number; maxDb?: number; stepDb?: number } | undefined): number[] => {
  const { minDb, maxDb, stepDb } = s as { minDb: number; maxDb: number; stepDb: number };
  return Array.from({ length: Math.round((maxDb - minDb) / stepDb) + 1 }, (_, i) => minDb + i * stepDb);
};

const toLin = (db: number): number => 10 ** (db / 10);
const toDb = (x: number): number => 10 * Math.log10(x);

/** An unmeasured number: the value the model uses and the range the real one is expected in. */
export interface HackrfOneEstimate {
  value: number;
  low: number;
  high: number;
  unit: string;
  basis: string;
}

/** Every number of this model that no document gives for a complete HackRF One. MEASURE these first. */
export const HACKRF_ONE_ESTIMATES = {
  transceiverMaxGainDb: {
    value: 99,
    low: 90,
    high: 102,
    unit: 'dB',
    basis: '[XCVR] total voltage gain, typical 99, minimum 90, no maximum given (+3 assumed); applied to a 50 ohm input',
  },
  mixerGainDb: {
    value: -4.5,
    low: -8,
    high: -2,
    unit: 'dB',
    basis: '[MIX] -2 dB with a 4:1 balun and -7 dB with 1:1, both without balun loss; -4 to -5 dB on the maker evaluation board (p. 21)',
  },
  mixerNoiseFigureDb: {
    value: 11,
    low: 10,
    high: 13,
    unit: 'dB',
    basis:
      '[MIX] 10 dB at low current, 13 dB at high linearity below 3 GHz; the firmware sets bias 2 of 1 to 7 ([FW] register 0x0B = 0x0400)',
  },
  mixerNoiseFigureHighBandDb: {
    value: 12,
    low: 11,
    high: 17,
    unit: 'dB',
    basis: '[MIX] 11 and 15 dB below 4 GHz; nothing above 4 GHz (+2 assumed)',
  },
  mixerInputCompressionDbm: {
    value: 6,
    low: 2,
    high: 11,
    unit: 'dBm',
    basis: '[MIX] p. 21, input power for 1 dB compression against bias current, read off a curve',
  },
  pathFilterLossDb: { value: 1, low: 0.4, high: 2.5, unit: 'dB', basis: 'low-pass or high-pass filter and board traces; assumed' },
  transceiverBalunLossDb: { value: 0.8, low: 0.4, high: 1.5, unit: 'dB', basis: 'balun ahead of the transceiver; assumed' },
  transceiverNoiseFigureLna16Db: { value: 22, low: 17, high: 27, unit: 'dB', basis: 'midway between the [XCVR] values at LNA 24 and 8' },
  transceiverNoiseFigureLna0Db: { value: 35, low: 27, high: 40, unit: 'dB', basis: '[XCVR] value at LNA 8 plus the 8 dB step' },
  transceiverCompressionLna16Dbm: {
    value: -12.5,
    low: -21,
    high: -4,
    unit: 'dBm',
    basis: 'midway between the [XCVR] values at LNA 24 and 8',
  },
  transceiverCompressionLna0Dbm: { value: 4, low: -4, high: 6, unit: 'dBm', basis: '[XCVR] value at LNA 8 plus the 8 dB step' },
  dcOffsetLsb: {
    value: 0.66,
    low: 0,
    high: 13,
    unit: 'LSB',
    basis:
      'root sum of the static transceiver offset (1 mV, 1 sigma, [XCVR]) and the converter offset (0.24 % of full scale typical, 5 % limit, [ADC]); leakage of the oscillator is not included',
  },
  imageRejectionDb: {
    value: 44,
    low: 30,
    high: 55,
    unit: 'dB',
    basis: 'from 0.1 dB and 0.15 degree (1 sigma, [XCVR]) with 0.03 dB and 0.1 degree ([ADC]); range assumed',
  },
  clockOffsetPpm: {
    value: 0,
    low: -27,
    high: 27,
    unit: 'ppm',
    basis: '[XTAL] 10 ppm at 25 C, 15 ppm over temperature, 2 ppm first-year aging, added; the offset of a given unit is unknown',
  },
} as const satisfies Record<string, HackrfOneEstimate>;

const EST = HACKRF_ONE_ESTIMATES;

/** [DOC] "HackRF One", Features: 1 MHz to 6 GHz. */
export const HACKRF_ONE_TUNING_RANGE_HZ: readonly [number, number] = [radio.tuning[0]!.minHz, radio.tuning[0]!.maxHz];
/** [DOC] "HackRF One", Features: 2 to 20 Msps. */
export const HACKRF_ONE_SAMPLE_RATE_RANGE_HZ: readonly [number, number] = [radio.sampleRatesHz.value[0]!.min, radio.sampleRatesHz.value[0]!.max];
/** [DOC] "Sampling Rate and Baseband Filters": lower rates than this are not recommended. */
export const HACKRF_ONE_RECOMMENDED_MIN_SAMPLE_RATE_HZ = 8e6;

/** [DOC] "Setting Gain Controls for RX": IF ("lna") gain, 0 to 40 dB in 8 dB steps. */
export const HACKRF_ONE_LNA_STEPS_DB: readonly number[] = stepsOf(LNA_STAGE);
/** [DOC] same section: baseband ("vga") gain, 0 to 62 dB in 2 dB steps. */
export const HACKRF_ONE_VGA_STEPS_DB: readonly number[] = stepsOf(VGA_STAGE);

/** Baseband filter settings the driver offers, Hz ([FW] hackrf.c, filter table; [XCVR] lists 2.25 MHz for the second). */
export const HACKRF_ONE_FILTER_BANDWIDTHS_HZ: readonly number[] = radio.basebandFiltersHz.value;

/** [DOC] "HackRF One", Maximum input power: -5 dBm; more can cause permanent damage. */
export const HACKRF_ONE_MAX_INPUT_DBM = product.model.ports[0]!.damageDbm as number;

/** Receive controls. `lnaDb` and `vgaDb` round down to a step, as the driver does. */
export interface HackrfOneGains {
  ampOn: boolean;
  lnaDb: number;
  vgaDb: number;
}

export interface HackrfOneSettings {
  centreHz: number;
  sampleRateHz: number;
  ampOn: boolean;
  lnaDb: number;
  /** Baseband filter setting; must be one of `HACKRF_ONE_FILTER_BANDWIDTHS_HZ`. Default: the driver's choice for the rate. */
  filterHz?: number;
}

function snapGain(value: number, steps: readonly number[], name: string): number {
  const max = steps.at(-1)!;
  if (!(value >= 0 && value <= max)) throw new RangeError(`${name} must be within 0 to ${max} dB`);
  return steps.findLast((s) => s <= value)!;
}

/** Gains the radio applies for a request ([FW] hackrf_set_lna_gain, hackrf_set_vga_gain: rounds down, refuses above the range). */
export function snapHackrfOneGains(request: HackrfOneGains): HackrfOneGains {
  return { ampOn: request.ampOn, lnaDb: snapGain(request.lnaDb, HACKRF_ONE_LNA_STEPS_DB, 'LNA gain'), vgaDb: snapGain(request.vgaDb, HACKRF_ONE_VGA_STEPS_DB, 'VGA gain') };
}

function checkCentre(centreHz: number): void {
  const [lo, hi] = HACKRF_ONE_TUNING_RANGE_HZ;
  if (!(centreHz >= lo && centreHz <= hi)) throw new RangeError(`centre frequency must be within ${lo} to ${hi} Hz`);
}

export interface HackrfOneRfPath {
  path: 'low-pass' | 'bypass' | 'high-pass';
  /** Frequency at the transceiver input, Hz. */
  ifHz: number;
}

/** RF path and transceiver frequency for a tuned frequency ([FW] tuning.c, automatic path selection). */
export function hackrfOneRfPath(centreHz: number): HackrfOneRfPath {
  checkCentre(centreHz);
  if (centreHz < 2170e6) return { path: 'low-pass', ifHz: 2650e6 - centreHz / 7 };
  if (centreHz < 2740e6) return { path: 'bypass', ifHz: centreHz };
  if (centreHz < 3600e6) return { path: 'high-pass', ifHz: 2170e6 + ((centreHz - 2740e6) * 57) / 86 };
  if (centreHz < 5100e6) return { path: 'high-pass', ifHz: 2350e6 + (centreHz - 3600e6) / 5 };
  return { path: 'high-pass', ifHz: 2500e6 + (centreHz - 5100e6) / 9 };
}

/**
 * Gain of the RF amplifier chip, dB. FITTED straight line through the typical 50 ohm values in [AMP] (0.5 to 6 GHz), within
 * 0.35 dB of them; held below 0.5 GHz. [DOC] "Setting Gain Controls for RX" says about 11 dB and less at higher frequencies.
 */
export function hackrfOneAmpGainDb(centreHz: number): number {
  return 12.9 - 0.43 * Math.max(0.5, centreHz / 1e9);
}

/** Noise figure of the amplifier chip, dB: middle of the 2.7 to 3.5 dB typical values in [AMP], 0.5 to 6 GHz. */
export const HACKRF_ONE_AMP_NOISE_FIGURE_DB = 3;
/** Output power of the amplifier chip at 1 dB compression, dBm: typical values 14.7 to 15.1 in [AMP]. */
const AMP_OUTPUT_P1DB_DBM = 14.9;

/** Loss of one SP3T switch, dB: line through the typical values in [SW3], within about 0.2 dB. */
const sp3tLossDb = (hz: number): number => 0.4 + (0.08 * hz) / 1e9;
/** Loss of one SPDT switch, dB: line through the typical values in [SW2], within about 0.1 dB. */
const spdtLossDb = (hz: number): number => 0.38 + (0.05 * hz) / 1e9;

/** Transceiver double-sideband noise figure by LNA setting, dB. [XCVR] at 40, 32, 24 and 8; estimates at 16 and 0. */
const TRANSCEIVER_NF_DB: Readonly<Record<number, number>> = {
  40: 2.3,
  32: 5.5,
  24: 17,
  16: EST.transceiverNoiseFigureLna16Db.value,
  8: 27,
  0: EST.transceiverNoiseFigureLna0Db.value,
};
/** Transceiver in-band input power at 1 dB compression by LNA setting, dBm. [XCVR] at 40, 32, 24 and 8; estimates at 16 and 0. */
const TRANSCEIVER_P1DB_DBM: Readonly<Record<number, number>> = {
  40: -37,
  32: -29,
  24: -21,
  16: EST.transceiverCompressionLna16Dbm.value,
  8: -4,
  0: EST.transceiverCompressionLna0Dbm.value,
};

interface Stage {
  gainDb: number;
  noiseFigureDb: number;
}

const loss = (db: number): Stage => ({ gainDb: -db, noiseFigureDb: db });

/** Stages from the antenna to the transceiver, with the index of the amplifier and mixer (-1 when not in the path). */
function rfStages(centreHz: number, ampOn: boolean): { stages: Stage[]; amp: number; mixer: number } {
  const { path, ifHz } = hackrfOneRfPath(centreHz);
  const stages: Stage[] = [loss(sp3tLossDb(centreHz))];
  let amp = -1;
  let mixer = -1;
  if (ampOn) {
    amp = stages.length;
    stages.push({ gainDb: hackrfOneAmpGainDb(centreHz), noiseFigureDb: HACKRF_ONE_AMP_NOISE_FIGURE_DB });
  }
  stages.push(loss(2 * sp3tLossDb(centreHz)));
  if (path === 'bypass') {
    stages.push(loss(spdtLossDb(ifHz) + EST.transceiverBalunLossDb.value));
  } else {
    stages.push(loss(4 * spdtLossDb(centreHz) + EST.pathFilterLossDb.value));
    mixer = stages.length;
    const nf = centreHz < 3e9 ? EST.mixerNoiseFigureDb.value : EST.mixerNoiseFigureHighBandDb.value;
    stages.push({ gainDb: EST.mixerGainDb.value, noiseFigureDb: nf });
    stages.push(loss(2 * spdtLossDb(ifHz) + EST.transceiverBalunLossDb.value));
  }
  return { stages, amp, mixer };
}

const sumGainDb = (stages: readonly Stage[]): number => stages.reduce((sum, s) => sum + s.gainDb, 0);

export interface HackrfOneCascade {
  /** Gain from the antenna port to the transceiver input, dB. */
  rfGainDb: number;
  /** Noise figure at the antenna port, dB, without the converter. */
  noiseFigureDb: number;
  /**
   * True where a chip works outside its specified frequency range, so the end values are held: below 30 MHz (mixer,
   * [MIX]), below 100 MHz with the amplifier on ([AMP]), and above 4 GHz (mixer noise figure, [MIX]).
   */
  extrapolated: boolean;
}

/**
 * RF gain and noise figure by the cascade formula (H. T. Friis, "Noise Figures of Radio Receivers", Proc. IRE 32, 1944).
 * The transceiver noise figure rises when the VGA is set low ([XCVR] typical curves). That is not modelled: at those settings
 * the converter noise is well above it at the output.
 */
export function hackrfOneCascade(settings: { centreHz: number; ampOn: boolean; lnaDb: number }): HackrfOneCascade {
  const { centreHz, ampOn } = settings;
  const lnaDb = snapGain(settings.lnaDb, HACKRF_ONE_LNA_STEPS_DB, 'LNA gain');
  const { stages } = rfStages(centreHz, ampOn);
  const all = [...stages, { gainDb: 0, noiseFigureDb: TRANSCEIVER_NF_DB[lnaDb] as number }];
  let factor = 1;
  let gainDb = 0;
  for (const s of all) {
    factor += (toLin(s.noiseFigureDb) - 1) / toLin(gainDb);
    gainDb += s.gainDb;
  }
  return {
    rfGainDb: sumGainDb(stages),
    noiseFigureDb: toDb(factor),
    extrapolated: centreHz < 30e6 || (ampOn && centreHz < 100e6) || centreHz > 4e9,
  };
}

/** [ADC] differential input range, +/-0.512 V: the peak voltage of a full-scale tone. */
const ADC_PEAK_V = 0.512;
const ADC_FULL_SCALE_DBM_50_OHM = toDb(ADC_PEAK_V ** 2 / 2 / 50 / 1e-3);

/** Antenna-port level of a tone that reaches converter full scale (0 dBFS), dBm. */
export function hackrfOneFullScaleDbm(centreHz: number, gains: HackrfOneGains): number {
  const g = snapHackrfOneGains(gains);
  const transceiverGainDb = EST.transceiverMaxGainDb.value - (40 - g.lnaDb) - (62 - g.vgaDb);
  return ADC_FULL_SCALE_DBM_50_OHM - transceiverGainDb - sumGainDb(rfStages(centreHz, g.ampOn).stages);
}

export type HackrfOneLimit = 'converter' | 'transceiver' | 'mixer' | 'amplifier';

export interface HackrfOneInputLimits {
  /** Antenna-port level at which each stage reaches 1 dB compression (converter: full scale), dBm; null when not in the path. */
  dbm: Record<HackrfOneLimit, number | null>;
  /** The stage that a rising in-band signal overloads first, and its level. */
  first: { stage: HackrfOneLimit; dbm: number };
  /** Level that can damage the radio, dBm, at any gain setting. */
  damageDbm: number;
}

/**
 * In-band overload levels at the antenna port. When `first.stage` is not the converter, lowering the VGA gain does not help:
 * the signal is already distorted although the samples do not reach the rails. The sample chain (`hackrfOneProfile`) only
 * clips at the converter, so a caller has to check this function for the other three.
 */
export function hackrfOneInputLimits(centreHz: number, gains: HackrfOneGains): HackrfOneInputLimits {
  const g = snapHackrfOneGains(gains);
  const { stages, amp, mixer } = rfStages(centreHz, g.ampOn);
  const dbm: HackrfOneInputLimits['dbm'] = {
    converter: hackrfOneFullScaleDbm(centreHz, g),
    transceiver: (TRANSCEIVER_P1DB_DBM[g.lnaDb] as number) - sumGainDb(stages),
    mixer: mixer < 0 ? null : EST.mixerInputCompressionDbm.value - sumGainDb(stages.slice(0, mixer)),
    // Input-referred: at 1 dB compression the output is 1 dB below input plus small-signal gain.
    amplifier: amp < 0 ? null : AMP_OUTPUT_P1DB_DBM + 1 - sumGainDb(stages.slice(0, amp + 1)),
  };
  let first: HackrfOneInputLimits['first'] = { stage: 'converter', dbm: dbm.converter as number };
  for (const stage of ['transceiver', 'mixer', 'amplifier'] as const) {
    const level = dbm[stage];
    if (level !== null && level < first.dbm) first = { stage, dbm: level };
  }
  return { dbm, first, damageDbm: HACKRF_ONE_MAX_INPUT_DBM };
}

/** Filter the driver picks for a sample rate: the widest setting up to 3/4 of it ([FW] hackrf_set_sample_rate). */
export function hackrfOneDefaultFilterHz(sampleRateHz: number): number {
  let pick = HACKRF_ONE_FILTER_BANDWIDTHS_HZ[0] as number;
  for (const bw of HACKRF_ONE_FILTER_BANDWIDTHS_HZ) if (bw <= 0.75 * sampleRateHz) pick = bw;
  return pick;
}

/**
 * Baseband filter response at an offset from the centre, dB. FITTED: a 7th-order Butterworth low-pass with its corner at 0.6
 * of the setting, floored at -90 dB. Against [XCVR] (10 MHz setting: 7 dB at 6.7, 57 at 15, 75 at 20, 90 above 40 MHz) within
 * 3 dB. Against the 1.75 MHz figures in [DOC] "Sampling Rate and Baseband Filters" (about 4 dB at 1 MHz, 33 dB at 2 MHz)
 * it is 2.5 and 6.2 dB off: the narrowest setting is less steep than the fit. The ripple (1.3 dB peak to peak, [XCVR]) is not modelled.
 */
export function hackrfOneFilterResponseDb(filterHz: number, offsetHz: number): number {
  if (!HACKRF_ONE_FILTER_BANDWIDTHS_HZ.includes(filterHz)) throw new RangeError('filter bandwidth is not one of the settings');
  return Math.max(-90, -toDb(1 + (Math.abs(offsetHz) / (0.6 * filterHz)) ** 14));
}

/** Thermal noise density at 290 K, dBm/Hz (Boltzmann constant, SI exact value). */
const KT0_DBM_HZ = toDb(1.380649e-23 * 290 * 1e3);
/** [ADC] signal-to-noise ratio, typical, tone 0.5 dB below full scale. */
const ADC_SNR_DB = 48.6;
/** Converter noise power on I and Q together, dBFS (0 dBFS: complex tone of amplitude 1, twice the power of one branch). */
const ADC_NOISE_DBFS = -(ADC_SNR_DB + 0.5);

/**
 * Receiver profile for one tuning, rate, amplifier, LNA and filter setting. The profile's gain axis is the VGA: pass the VGA
 * gain as `gainDb` to `ReceiverFrontend` (its default is the highest step, 62 dB). Build a new profile after changing any
 * other control, retuning included: the level and noise tables hold for `settings.centreHz`.
 *
 * The samples come out as unsigned bytes; the radio itself delivers signed ones, which are the same bytes XOR 0x80.
 */
export function hackrfOneProfile(settings: HackrfOneSettings): ReceiverProfile {
  const { centreHz, sampleRateHz } = settings;
  const [minRate, maxRate] = HACKRF_ONE_SAMPLE_RATE_RANGE_HZ;
  if (!(sampleRateHz >= minRate && sampleRateHz <= maxRate)) {
    throw new RangeError(`sample rate must be within ${minRate} to ${maxRate} S/s`);
  }
  const gains = snapHackrfOneGains({ ampOn: settings.ampOn, lnaDb: settings.lnaDb, vgaDb: 0 });
  const filterHz = settings.filterHz ?? hackrfOneDefaultFilterHz(sampleRateHz);
  const fullScaleVga0Dbm = hackrfOneFullScaleDbm(centreHz, gains);
  const inputNoiseDbmHz = KT0_DBM_HZ + hackrfOneCascade({ centreHz, ...gains }).noiseFigureDb;
  const adcFloorDbfsHz = ADC_NOISE_DBFS - toDb(sampleRateHz);
  const fractionOfNyquist = Array.from({ length: 41 }, (_, i) => i / 40);
  return {
    id: product.id,
    description: 'HackRF One, receive path (MAX2837 revisions), from published documents. EXPERIMENTAL, no unit measured.',
    provisional: true,
    tunerRangeHz: HACKRF_ONE_TUNING_RANGE_HZ,
    directRangeHz: null,
    adcClockHz: sampleRateHz,
    minSampleRateHz: minRate,
    maxSampleRateHz: maxRate,
    gainStepsDb: HACKRF_ONE_VGA_STEPS_DB,
    nominalFullScaleDbmAtZeroGain: fullScaleVga0Dbm,
    receiverFloorDbfsHz: HACKRF_ONE_VGA_STEPS_DB.map((vga) =>
      toDb(toLin(inputNoiseDbmHz - (fullScaleVga0Dbm - vga)) + toLin(adcFloorDbfsHz)),
    ),
    floorWindowResponseDb: 0,
    adcFloorDbfsHz,
    // Derived: ADC_SNR_DB is 0.316 LSB rms per branch; without the 0.289 LSB of an ideal 8-bit converter, 0.13 remains.
    adcInputNoiseLsbRms: 0.13,
    // I and Q have a converter each, so only the per-branch rails clip; there is no real IF signal to limit.
    adcClipLevel: Number.POSITIVE_INFINITY,
    dcOffsetLsb: { i: EST.dcOffsetLsb.value, q: EST.dcOffsetLsb.value },
    passband: [
      {
        sampleRateHz,
        fractionOfNyquist,
        responseDb: fractionOfNyquist.map((x) => hackrfOneFilterResponseDb(filterHz, (x * sampleRateHz) / 2)),
      },
    ],
    imageRejectionDb: EST.imageRejectionDb.value,
    // Derived: atan of 0.18 degree (phase error) over 0.104 dB (gain error), the same figures as the rejection.
    imagePhaseRad: 0.26,
    // None documented. Internal lines are likely; they need a terminated-input measurement.
    spurs: [],
    // The drift of the crystal is not documented as a rate; only its total range is, see `clockOffsetPpm`.
    clock: { offsetPpm: EST.clockOffsetPpm.value, drift: [] },
    directFullScaleDbm: Number.NaN,
    sources: {
      tuningRange: 'cited',
      sampleRates: 'cited',
      gainSteps: 'cited',
      fullScale: 'nominal',
      fullScaleAnchor: 'assumed',
      receiverFloor: 'derived',
      adcInputNoise: 'derived',
      adcClipLevel: 'assumed',
      dcOffset: 'assumed',
      passband: 'fitted',
      imageRejection: 'assumed',
      spurs: 'assumed',
      clockOffset: 'assumed',
      clockDrift: 'assumed',
    },
  };
}

/** The documentation's suggested starting point ([DOC] "Setting Gain Controls for RX"): amplifier off, LNA 16, at 100 MHz and 10 MS/s. */
export const HACKRF_ONE: ReceiverProfile = hackrfOneProfile({ centreHz: 100e6, sampleRateHz: 10e6, ampOn: false, lnaDb: 16 });
