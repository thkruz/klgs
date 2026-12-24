/**
 * RTL-SDR Blog V3 (RTL2832U with R820T/R820T2) front-end profile. EXPERIMENTAL.
 *
 * What the maker and the driver state (ranges, steps, rates, connections) is in `rtlsdr-blog-v3.json`. This file has how it behaves.
 *
 * Provenance: one RTL-SDR Blog V3 unit, about +/-2 dB absolute. Gain steps, level anchor, frequency response 30 to
 * 340 MHz (it includes the generator's own flatness) and the single-tone clip level: signal generator through a 30 dB
 * attenuator, 2026-12-18. Own-noise floor and internal spurs: terminated input (50 ohm), 2026-12-17. Passband, DC offset
 * and the broadband clip level: the same unit receiving off-air on 2026-12-17, uncalibrated. Levels are dBFS of the 8-bit
 * samples decoded as (byte - 127.5)/127.5, full scale 1.0 per branch.
 * Measured on one unit and still modelled. Not measured: response above 340 MHz, attenuator and cable loss, generator
 * accuracy, cold start, unit-to-unit spread. The frequency error of an individual unit is not part of the profile: its
 * clock values are assumed typical ones. "Cited" facts come from the manufacturer's V3 datasheet page (rtl-sdr.com,
 * "RTL-SDR Blog V3 Datasheet": sections "Basic Information", "TCXO", "HF direct sampling circuit").
 */
import { type DirectSpurs, type FixedSpur, type OwnNoiseTable, ownNoiseTotalDbfsHz, type ReceiverProfile } from 'rftk/rx-frontend';
import product from './rtlsdr-blog-v3.json';

const { radio } = product;
const rates = radio.sampleRatesHz.value;
const rangeBy = (way: string): [number, number] => {
  const { minHz, maxHz } = radio.tuning.find((t) => t.by === way)!;
  return [minHz, maxHz];
};

/**
 * Tuner gain steps (dB): the driver's NOMINAL table of 29 values, as the measured unit reported it. These are the steps
 * the device accepts, not measured step sizes: those are in `RTLSDR_V3_MEASURED_GAIN_DB`.
 */
export const RTLSDR_V3_GAIN_STEPS_DB: readonly number[] = radio.gainStages.value[0]!.stepsDb;

/**
 * Bench measurement, 2026-12-18, one RTL-SDR Blog V3 unit, signal generator through a 30 dB attenuator, about +/-2 dB
 * absolute (generator level accuracy, attenuator and cable loss not separately measured). Gain of each step relative
 * to the lowest step, dB, same order as `RTLSDR_V3_GAIN_STEPS_DB` (the labels stay the selector the driver reports).
 * Average over two to three generator levels per step, 100 MHz. Labels 43.9 and 44.5, and 48.0 and 49.6, measured the
 * same gain: kept as measured. Total range 49.96 dB. Steps are uneven against the labels (label 2.7 is +8.28 dB).
 */
export const RTLSDR_V3_MEASURED_GAIN_DB: readonly number[] = [
  0.0, 3.59, 4.63, 8.28, 9.93, 12.83, 14.22, 16.25, 17.66, 19.29, 20.75, 23.42, 24.88, 27.4, 28.74, 31.47, 32.81, 35.65, 37.1, 39.07, 40.54,
  41.78, 43.11, 44.39, 45.66, 48.03, 48.03, 49.99, 49.96,
];

/**
 * Absolute anchor, bench measurement 2026-12-18 (+/-2 dB): a CW tone of P dBm at the antenna port, 100 MHz, gain label
 * 19.7, reads P + 42.92 dBFS (0 dBFS = full-scale complex tone; two generator levels gave 42.37 and 43.47). Full scale
 * at the lowest step is therefore -42.92 + 23.42 = -19.50 dBm at 100 MHz (about -20 dBm measured), -69.5 dBm at the top
 * step (about -70 dBm measured).
 */
export const RTLSDR_V3_ANCHOR_DBFS_MINUS_DBM = 42.92;
export const RTLSDR_V3_FULL_SCALE_DBM_AT_LOWEST_STEP_100MHZ = -RTLSDR_V3_ANCHOR_DBFS_MINUS_DBM + 23.42;

/**
 * Level against tuned frequency relative to 100 MHz, dB, bench measurement 2026-12-18, gain label 19.7, 30 to 340 MHz.
 * Includes the signal generator's own flatness (not separately known), so it is the response of generator plus
 * attenuator plus cable plus radio. Linear in dB between points; held at the end values outside 30 to 340 MHz (not
 * measured: the profile reports `responseExtrapolated`). Above 350 MHz the response is not measured.
 */
export const RTLSDR_V3_FREQUENCY_RESPONSE = {
  referenceMhz: 100,
  mhz: [30, 50, 72, 100, 120, 146, 200, 222, 250, 300, 340],
  db: [-3.65, -4.7, 0.34, 0, -0.67, -0.87, 1.07, 1.8, 3.14, 3.93, 3.81],
} as const;

const OWN_NOISE_LABELS_DB = [12.5, 19.7, 28.0, 36.4, 42.1, 49.6] as const;

/**
 * Own noise, 50-ohm terminator on the SMA input, 2.048 MS/s, 1.5 s per point, Welch PSD (Hann, 8192 points, effective
 * noise bandwidth 375 Hz), median over the central 80 % of the band, bench measurement 2026-12-17 (the lowest
 * gain step from the corrected run). Total output floor dBFS/Hz, one row per tuned frequency, one column per gain
 * label in `OWN_NOISE_LABELS_DB` (axis converted to the measured gain). At the lowest step the floor is -108.0 dBFS/Hz
 * (0.49 to 0.50 LSB rms) at every frequency 30 to 1700 MHz: the 8-bit converter, not the tuner. Not measured: other
 * sample rates (the floor is a density; the model scales it), cold start, other units.
 */
export const RTLSDR_V3_OWN_NOISE_MHZ: readonly number[] = [
  // The 72.8 MHz row's frequency is rounded.
  30, 50, 72.8, 100, 146, 222, 315, 435, 446, 868, 915, 1090, 1420, 1575, 1700,
];
export const RTLSDR_V3_OWN_NOISE_FLOOR_DBFS_HZ: readonly (readonly number[])[] = [
  [-107.13, -106.05, -103.96, -100.95, -97.27, -97.24],
  [-107.66, -107.14, -105.84, -103.33, -100.24, -99.37],
  [-107.7, -107.17, -105.47, -102.13, -98.55, -96.47],
  [-107.79, -107.39, -106.04, -103.07, -99.84, -97.27],
  [-107.85, -107.52, -106.37, -103.7, -100.75, -98.02],
  [-107.82, -107.37, -105.67, -102.16, -98.8, -95.64],
  [-107.86, -107.44, -105.55, -101.67, -97.99, -94.59],
  [-107.87, -107.46, -105.57, -101.71, -97.97, -94.54],
  [-107.88, -107.48, -105.62, -101.79, -98.13, -94.83],
  [-107.89, -107.51, -105.75, -103.19, -100.99, -99],
  [-107.9, -107.53, -105.8, -103.46, -101.43, -99.45],
  [-107.92, -107.6, -106.17, -104.46, -102.83, -100.88],
  [-107.97, -107.75, -106.9, -105.77, -104.21, -102.98],
  [-107.96, -107.77, -107.04, -106.13, -104.72, -103.92],
  [-107.97, -107.78, -107.14, -106.39, -105.13, -104.47],
];

function measuredGainOfLabel(label: number): number {
  return RTLSDR_V3_MEASURED_GAIN_DB[RTLSDR_V3_GAIN_STEPS_DB.indexOf(label)] as number;
}

export const RTLSDR_V3_OWN_NOISE: OwnNoiseTable = {
  mhz: RTLSDR_V3_OWN_NOISE_MHZ,
  gainDb: OWN_NOISE_LABELS_DB.map(measuredGainOfLabel),
  floorDbfsHz: RTLSDR_V3_OWN_NOISE_FLOOR_DBFS_HZ,
  flatDbfsHz: -108.0,
  measuredAtSampleRateHz: 2.048e6,
  measurementEnbwHz: (1.5 * 2.048e6) / 8192,
};

const spurAxis = (labels: readonly number[], db: readonly number[]) =>
  labels.map((l, i) => ({ gainDb: measuredGainOfLabel(l), db: db[i] as number }));

/**
 * Internal spurs seen with the terminated input (bench measurement 2026-12-17): height over the floor in the
 * measurement's bins, at the gain labels where they were seen (a spur was only listed above 8 dB). Below and above the
 * measured gains the rule in each entry applies: `extrapolate` continues the first or last slope (not below 0 dB),
 * `hold` repeats the end value, `absent` means not seen. The 1699.2 MHz line was only seen at the two highest steps,
 * measured with the tuner at 1700 MHz. The origin of the
 * 445.5027 and 1419.5115 MHz lines is not established (they are not multiples of the 28.8 MHz clock): they may belong
 * to this unit or to its host.
 */
export const RTLSDR_V3_FIXED_SPURS: readonly FixedSpur[] = [
  {
    rfHz: 446.4003e6,
    heightOverFloorDb: spurAxis([12.5, 19.7, 28.0, 36.4, 42.1, 49.6], [8.8, 14.8, 21.2, 25.4, 27.7, 30]),
    belowRange: 'extrapolate',
    aboveRange: 'hold',
  },
  {
    rfHz: 445.5027e6,
    heightOverFloorDb: spurAxis([19.7, 28.0, 36.4, 42.1, 49.6], [9.1, 15.1, 19.1, 21.3, 23.6]),
    belowRange: 'extrapolate',
    aboveRange: 'hold',
  },
  {
    rfHz: 1419.5115e6,
    heightOverFloorDb: spurAxis([12.5, 19.7, 28.0, 36.4, 42.1], [12, 11.7, 10.3, 9.3, 8]),
    belowRange: 'hold',
    aboveRange: 'extrapolate',
  },
  {
    rfHz: 1699.2e6,
    heightOverFloorDb: spurAxis([42.1, 49.6], [13.5, 9.3]),
    belowRange: 'absent',
    aboveRange: 'hold',
  },
];

/**
 * HF direct sampling (bench measurement 2026-12-17, 3.5 to 21.2 MHz, 2.048 MS/s): lines at +/- one eighth of the
 * sample rate (+/-256 kHz) 14.4 to 17.1 dB over the floor of about -115.6 dBFS/Hz in the 375 Hz bins, i.e. a tone of
 * -115.6 + 15.6 + 25.7 = -74.3 dBFS each (mean of five tuned frequencies). The direct-sampling floor itself
 * (0.20 to 0.24 LSB rms, -115 to -116 dBFS/Hz, below one converter step) and its DC offset (-0.45 LSB) are not modelled.
 */
export const RTLSDR_V3_DIRECT_SPURS: DirectSpurs = { offsetFractionOfSampleRate: [-0.125, 0.125], powerDbfs: -74.3 };

export const RTLSDR_BLOG_V3: ReceiverProfile = {
  id: product.id,
  description: 'RTL-SDR Blog V3 (RTL2832U, R820T/R820T2), one unit, bench-measured 2026-12-18 (about +/-2 dB absolute). EXPERIMENTAL.',
  provisional: true,
  // Cited: tuner tunes down to about 24 MHz; 500 kHz to 1766 MHz overall; direct sampling 500 kHz to about 24 MHz.
  tunerRangeHz: rangeBy('tuner'),
  directRangeHz: rangeBy('direct-sampling'),
  // Cited: the RTL2832U samples at 28.8 MHz in direct sampling; images mirror about 14.4 MHz.
  adcClockHz: 28.8e6,
  // Measured: no lost samples in 60 s at 1.024, 2.048, 2.4, 2.56 and 3.2 MS/s. Lower limit: the driver refuses
  // rates at or below 225 kHz; the passband is only measured from 1.024 MS/s (held constant below) and up to 2.4 MS/s
  // (ASSUMED: the 2.4 MS/s roll-off is held above, so 2.56 and 3.2 MS/s use it unchanged).
  // The profile holds only the outer limits. The driver also refuses 300 001 to 900 000 S/s: ask `takesSampleRate`.
  maxSampleRateHz: Math.max(...rates.map((r) => r.max)),
  minSampleRateHz: Math.min(...rates.map((r) => r.min)),
  gainStepsDb: RTLSDR_V3_GAIN_STEPS_DB,
  measuredGainDb: RTLSDR_V3_MEASURED_GAIN_DB,
  frequencyResponse: RTLSDR_V3_FREQUENCY_RESPONSE,
  nominalFullScaleDbmAtZeroGain: RTLSDR_V3_FULL_SCALE_DBM_AT_LOWEST_STEP_100MHZ,
  ownNoise: RTLSDR_V3_OWN_NOISE,
  fixedSpurs: RTLSDR_V3_FIXED_SPURS,
  directSpurs: RTLSDR_V3_DIRECT_SPURS,
  // Terminated own-noise floor at 435 MHz per step (derived from `ownNoise`). Not used by the model while `ownNoise`
  // is present.
  receiverFloorDbfsHz: RTLSDR_V3_MEASURED_GAIN_DB.map((g) => ownNoiseTotalDbfsHz(RTLSDR_V3_OWN_NOISE, 435, g).dbfsHz),
  // Measured: terminated floor at the lowest gain step (30 to 1700 MHz), 0.49 to 0.50 LSB rms per branch.
  adcFloorDbfsHz: -108.0,
  // Not used by the model while `ownNoise` is present.
  floorWindowResponseDb: 0,
  // Derived: the analogue noise at the ADC input that, with the 8-bit quantiser and the DC offset below, gives the
  // measured 0.49 LSB rms (ideal quantisation alone: 0.29 LSB). Solved exactly over the 256 quantiser cells for a
  // Gaussian input: sigma = 0.323 LSB gives std 0.490 and mean -0.126 LSB (measured at 435 MHz, 0.9 dB: mean
  // -0.128 LSB, which the model reproduces without being fitted to it). Modelled as analogue noise at the ADC
  // input; its source is not identified.
  adcInputNoiseLsbRms: 0.323,
  // FITTED to the bench level sweep, 2026-12-18 (one unit, CW tone, generator through a 30 dB attenuator, gain labels
  // 19.7, 28.0, 49.6): c = 1.17, with the per-branch 8-bit rail clamp that follows. The tone reads linear to the rails
  // (0 dBFS), then hard clipping puts half the samples on the rails (0.537 at saturation) and the fundamental stops at
  // +1.35 dBFS. Both are reproduced by an envelope limiter that saturates at 4c/pi = 1.49 (the converter input stops
  // growing, c = 1.17) followed by the clamp at +-1 (rail fraction (2/pi) acos(1/1.49) = 0.537, fundamental
  // (2/pi)(1.49 asin(1/1.49) + sqrt(1 - 1/1.49^2)) = +1.34 dBFS). Model against the sweep, rows above -3 dBFS: tone within
  // 0.8 dB and rail fraction within 0.08, except label 49.6 at -70 dBm (0 against 0.163 measured; the test allows 0.17). This is the DEFAULT (`clip: 'single-tone'`).
  // The fit for `adcClipLevelBroadband` below (0.9) is a different condition and stays selectable as
  // `clip: 'broadband'`: a single tone and a wideband signal do not clip alike, and with c = 1.17 such a signal reads
  // too high (5 to 9 % in median envelope at 36.4 and 49.6 dB), while with c = 0.9 the single tone saturates at
  // +0.70 dBFS (+1.2 before the rail clamp) and 0.33 rails (measured +1.35, 0.537).
  adcClipLevel: 1.17,
  // FITTED on the same unit to a strong wideband signal (one dominant FM component plus other content ASSUMED white),
  // nominal gain steps, 32.8 to 49.6 dB, 2026-12-17. Swept c = 0.86 to 0.96. With c = 0.9 the model's median output
  // envelope is within 1.7 % of the measured one at 32.8, 36.4 and 49.6 dB and its byte rail fraction at 49.6 dB is
  // 26.7 % (measured 27.8 %); at lower steps it is low (0.28 and 6.96 % against 1.48 and 11.7 %). A fit of one
  // parameter to one signal: not an independent check of the device.
  // Shows where the 8-bit output saturates relative to the analogue clip; see the limiter in `rftk/rx-frontend`.
  adcClipLevelBroadband: 0.9,
  // Measured: mean byte - 127.5 is -0.100 to -0.106 LSB on I and Q alike at 12 settings up to 1575 MHz, gains 0.9 to
  // 49.6, and in direct sampling. That one constant gives the center spike: -59 dBFS, i.e. 11 to 17 dB over the floor
  // at 915 to 1575 MHz and hidden in the floor at 30 to 600 MHz, as observed.
  dcOffsetLsb: { i: -0.102, q: -0.102 },
  // The table is held below 1.024 MS/s and above 2.4 MS/s (ASSUMED, not measured at 2.56 or 3.2 MS/s).
  // Measured at 1420 MHz, gain 49.6 dB, 10 s, median per band, reference the mean of +-10 % of Nyquist, average of
  // the + and - sides (they differ by less than 0.2 dB). Values carry about +-0.3 dB of estimation noise. The value at
  // 1.0 is ASSUMED: linear extrapolation of the 0.9 to 0.98 slope.
  passband: [
    {
      sampleRateHz: 1.024e6,
      fractionOfNyquist: [0, 0.1, 0.25, 0.5, 0.75, 0.9, 0.98, 1],
      responseDb: [0, 0, -0.425, -0.175, -0.265, -1.885, -2.67, -2.866],
    },
    {
      sampleRateHz: 2.048e6,
      fractionOfNyquist: [0, 0.1, 0.25, 0.5, 0.75, 0.9, 0.98, 1],
      responseDb: [0, 0, -0.395, -0.205, -0.665, -3.045, -4.09, -4.351],
    },
    {
      sampleRateHz: 2.4e6,
      fractionOfNyquist: [0, 0.1, 0.25, 0.5, 0.75, 0.9, 0.98, 1],
      responseDb: [0, 0, -0.38, -0.22, -1.025, -3.89, -5.21, -5.54],
    },
  ],
  // ASSUMED off. The R820T is a low-IF tuner and the RTL2832U forms I and Q digitally, so a mirror about the center
  // is not expected (suspected, not observed). No small-signal image rejection figure has been measured.
  imageRejectionDb: Number.POSITIVE_INFINITY,
  imagePhaseRad: 0,
  // The radio's own spurs are the fixed-RF-frequency `fixedSpurs` and `directSpurs` above. This field is for profiles
  // with observed-offset lines.
  spurs: [],
  // ASSUMED typical values, not those of any unit. Cited: TCXO initial offset 0 to 2 ppm, temperature drift about 0.5
  // to 1 ppm. The offset is the middle of the first range; the drift is three slow sinusoids whose amplitudes sum to
  // 0.5 ppm, with assumed periods.
  clock: {
    offsetPpm: 1,
    drift: [
      { amplitudePpm: 0.3, periodS: 1800 },
      { amplitudePpm: 0.15, periodS: 660 },
      { amplitudePpm: 0.05, periodS: 170 },
    ],
  },
  // ASSUMED placeholder: no measurement or cited figure for the direct-sampling full scale.
  directFullScaleDbm: -30,
  // 'measured' below means measured on one unit (see `provisional`). `passband`, `dcOffset` and the broadband clip
  // level come from off-air reception, uncalibrated; the other measured values from generator and terminated runs.
  sources: {
    gainSteps: 'measured',
    fullScale: 'calibrated',
    fullScaleAnchor: 'calibrated',
    frequencyResponse: 'measured',
    receiverFloor: 'measured',
    adcInputNoise: 'derived',
    adcClipLevel: 'fitted',
    dcOffset: 'measured',
    passband: 'measured',
    imageRejection: 'assumed',
    spurs: 'measured',
    directSpurs: 'measured',
    clockOffset: 'assumed',
    clockDrift: 'assumed',
    tuningRange: 'cited',
    directFullScale: 'assumed',
  },
};
