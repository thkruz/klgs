/**
 * Contracts for a composable RF environment (Experimental tier; nothing here is Verified and none of it is in the
 * validation matrix). A receiver engine combines a physical receiver, recorded IQ and synthetic transmitters on one master
 * sample grid. These types say what each contributor must declare so that can be done without guessing.
 *
 * Receive only: there is no transmit field, mode or type anywhere in this package. A "synthetic transmitter" is a signal
 * computed locally and added to received samples; nothing is sent to a radio.
 *
 * JSON rule: every document here is plain JSON. Sample indices and nanosecond times are decimal strings (they exceed
 * 2^53); frequencies in Hz and powers in dB are numbers.
 */

export type Hz = number;
export type Dbm = number;
/** A non-negative integer as a decimal string (sample index or count beyond 2^53). */
export type SampleIndex = string;

// ---- Level and calibration -------------------------------------------------------------------------------------------

/**
 * How much is known about absolute level.
 * - unknown: only relative digital measurements (dBFS) may be shown.
 * - nominal: an estimated response (datasheet or model); dBm may be shown only when marked as an estimate.
 * - calibrated: a measured, device-specific response; dBm and S-units may be shown.
 */
export type LevelState = 'unknown' | 'nominal' | 'calibrated';

/** One measured or estimated point: the antenna-port power that reads 0 dBFS at one frequency and gain configuration. */
export interface CalibrationPoint {
  readonly frequencyHz: Hz;
  /** Gain-stage settings this point holds for, by stage name (for example { lna: 32, vga: 36, amp: 0 }). */
  readonly gains: Readonly<Record<string, number>>;
  readonly fullScaleDbm: Dbm;
  /** Expanded uncertainty of `fullScaleDbm`, dB (required when the profile state is 'calibrated'). */
  readonly uncertaintyDb?: number;
}

/** Device-specific level response. One profile belongs to one physical device (or one model, when nominal). */
export interface CalibrationProfile {
  readonly schema: 'rftk-calibration-profile/1';
  readonly id: string;
  readonly state: Exclude<LevelState, 'unknown'>;
  readonly device: { readonly kind: string; readonly serial?: string; readonly firmware?: string };
  /** ISO 8601 date of the measurement; absent for a nominal profile. */
  readonly measuredAt?: string;
  /** How the points were obtained (instrument, method, report path). Free text, never read by the engine. */
  readonly method?: string;
  readonly points: readonly CalibrationPoint[];
  /**
   * Nominal change of full scale per dB of each gain stage (normally -1: one more dB of gain lowers the full-scale
   * power by one dB). Used only to reach a gain configuration that has no measured point; the result is then 'nominal'.
   */
  readonly gainSlopes?: Readonly<Record<string, number>>;
}

/** Result of a level lookup. `fullScaleDbm` is null when nothing supports a number. */
export interface LevelReference {
  readonly state: LevelState;
  readonly fullScaleDbm: Dbm | null;
  readonly uncertaintyDb: number | null;
}

// ---- Source capabilities ---------------------------------------------------------------------------------------------

export interface GainStage {
  readonly name: string;
  readonly minDb: number;
  readonly maxDb: number;
  /** Null when the steps are uneven; `stepsDb` then has every setting. */
  readonly stepDb: number | null;
  readonly stepsDb?: readonly number[];
  /** A stage that exists on the device but that this software will not switch on (for example an RF amplifier). */
  readonly locked?: boolean;
}

/**
 * What a contributor can say about lost samples. 'exact' = every lost sample is counted; 'detected' = a loss is seen
 * but not sized; 'none' = losses at this point cannot be observed at all.
 */
export type Observability = 'exact' | 'detected' | 'none';
export interface LossObservability {
  /** Converter to device buffer (inside the radio). */
  readonly device: Observability;
  /** Device to host (USB or network transfers). */
  readonly transport: Observability;
  /** Host buffers, rings and DSP queues (always exact: this software counts its own drops). */
  readonly application: 'exact';
}

export interface ReceiverSourceCapabilities {
  /** A master defines the sample grid and clock; an overlay is aligned to a master. */
  readonly role: 'master-capable' | 'overlay-only';
  readonly live: boolean;
  readonly seekable: boolean;
  readonly retunable: boolean;
  readonly finite: boolean;
  /** Same output for the same configuration and seed (synthetic sources, recordings). */
  readonly deterministic: boolean;
  readonly tuneRangeHz: readonly [Hz, Hz] | null;
  /** Discrete rates, a continuous range, or several ranges with gaps between them. */
  readonly sampleRatesHz: readonly Hz[] | { readonly min: Hz; readonly max: Hz } | readonly { readonly min: Hz; readonly max: Hz }[];
  readonly basebandFiltersHz: readonly Hz[];
  readonly gainStages: readonly GainStage[];
  readonly level: LevelState;
  /** Frequency error of the device clock, ppm; null when not measured. */
  readonly clock: { readonly frequencyErrorPpm: number | null; readonly uncertaintyPpm: number | null };
  readonly loss: LossObservability;
}

// ---- Sample continuity ---------------------------------------------------------------------------------------------

/**
 * Sample continuity over one run. Every kind of loss is its own field; a null means "cannot be observed here", which is
 * different from zero. `verdict` is derived by `continuityVerdict` and never set by hand.
 */
export interface ContinuityReport {
  readonly samplesDelivered: SampleIndex;
  /** Host monotonic clock, nanoseconds, first delivered sample to last. */
  readonly elapsedNs: SampleIndex;
  readonly nominalSampleRateHz: Hz;
  /** Samples this software dropped itself (ring full, sink refused), exact. */
  readonly applicationLostSamples: SampleIndex;
  readonly ringDroppedFrames: number;
  readonly dspOverruns: number;
  /** Transfers that ended with a status other than ok. */
  readonly transportFailures: number;
  /** Transfers shorter than requested. */
  readonly transportShortTransfers: number;
  /** Stream discontinuities seen for any reason (loss, retune, gain change, restart). */
  readonly discontinuities: number;
  /** Overruns counted by the device itself; null when the device has no such counter. */
  readonly deviceOverrunEvents: number | null;
  /** Longest single device overrun, bytes; null when unobservable. */
  readonly deviceLongestOverrunBytes: number | null;
  /**
   * Bytes the device reports having sent minus bytes the host received, read with the stream stopped; null when
   * unobservable. Positive = bytes lost on the way. Negative cannot happen on a working system and is an inconsistency.
   */
  readonly deviceSentMinusHostBytes: number | null;
  /** Loss events whose size is not known. */
  readonly unknownLossEvents: number;
  /** (delivered / elapsed - nominal) / nominal, ppm. Includes the error of both the device clock and the host clock. */
  readonly rateErrorPpm: number;
  /** How far `rateErrorPpm` can be trusted, ppm (host clock tolerance plus edge timing). */
  readonly rateErrorUncertaintyPpm: number;
  readonly audioUnderruns: number | null;
}

/**
 * - loss: at least one loss was observed.
 * - inconsistent: the readings contradict each other or are not valid counts (the host holds more bytes than the device
 *   says it sent, a counter is negative or not a whole number, an overrun has a size but no event). The instruments
 *   cannot be trusted, so nothing is proven either way.
 * - no-loss-proven: the device's overrun counter and its sent-versus-received byte difference were both READ, both are
 *   exactly zero, and nothing else was observed. A declaration that a stage is observable is never enough on its own.
 * - no-loss-detected: nothing was observed, but at least one of those readings is unavailable.
 */
export type ContinuityVerdict = 'loss' | 'inconsistent' | 'no-loss-proven' | 'no-loss-detected';

// ---- RF environment --------------------------------------------------------------------------------------------------

export type Modulation =
  | { readonly type: 'wfm'; readonly deviationHz: Hz; readonly preEmphasisUs: 0 | 50 | 75; readonly stereo?: boolean }
  | { readonly type: 'nfm'; readonly deviationHz: Hz; readonly toneSquelchHz?: Hz }
  | { readonly type: 'am'; readonly depth: number }
  | { readonly type: 'ssb'; readonly sideband: 'usb' | 'lsb' }
  | { readonly type: 'cw'; readonly wpm: number }
  | { readonly type: 'carrier' }
  | { readonly type: 'noise'; readonly bandwidthHz: Hz };

// ---- Content, virtual transmitters, propagation ---------------------------------------------------------------------------
// Four separate things, so each can be reused and replaced on its own:
//   content        what is said or played (compressed audio, playlists, text, protocol messages, scripts, generators)
//   transmitter    how it is put on the air (modulation, bandwidth, carrier, timing, impairments)
//   propagation    what arrives at the receiver (power, path loss, fading, multipath)
//   composition    how it meets the received spectrum (additive, replacement, reserved)
// Modulated IQ is always generated on demand from these. A precomputed IQ file is never needed for a simulated station.

/**
 * A reusable piece of source content, stored once and referenced by id from any number of transmitters and scenarios.
 * Audio stays in its original compressed form; it is decoded in small pieces while it plays.
 */
export interface ContentAsset {
  readonly id: string;
  readonly kind: 'audio' | 'text' | 'messages' | 'script';
  /** Where the bytes are: a path relative to the environment document, or a content address. */
  readonly uri: string;
  /** Hex SHA-256 of the bytes. The identity of the asset: two assets with one hash are stored once. */
  readonly sha256: string;
  readonly mediaType?: string;
  readonly bytes?: number;
  /**
   * Playing time, seconds. Required for audio that loops or sits in a playlist, so the position in a broadcast can be
   * worked out from scene time alone, without decoding anything.
   */
  readonly durationS?: number;
  readonly title?: string;
  readonly license?: string;
}

/** What a transmitter carries. Everything here is compact; none of it is IQ. */
export type ContentSource =
  | { readonly type: 'silence' }
  | { readonly type: 'tone'; readonly frequencyHz: Hz; readonly level: number }
  | { readonly type: 'asset'; readonly assetId: string; readonly loop: boolean; readonly startOffsetS?: number }
  | { readonly type: 'playlist'; readonly items: readonly { readonly assetId: string; readonly gapS?: number }[]; readonly loop: boolean }
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'messages'; readonly assetId: string; readonly intervalS: number }
  | { readonly type: 'procedural'; readonly generator: string; readonly params: Readonly<Record<string, number | string | boolean>> };

/** Imperfections of the simulated transmitter itself (not of the path). */
export interface TransmitterImpairments {
  readonly frequencyOffsetHz?: Hz;
  readonly driftHzPerS?: number;
  /** Key-up and key-down ramp, milliseconds. */
  readonly powerRampMs?: number;
  /** Fraction of full deviation or modulation depth actually used, 0..1 and above for over-modulation. */
  readonly modulationLevel?: number;
}

/** What reaches the receiver's antenna port. */
export type Propagation =
  | { readonly type: 'received'; readonly powerDbm: Dbm }
  | {
      readonly type: 'path';
      /** Radiated power toward the receiver, dBm. */
      readonly eirpDbm: Dbm;
      readonly pathLossDb: number;
      /** Receive antenna gain toward the transmitter less feed-line loss, dB. */
      readonly receiveGainDb?: number;
      readonly fading?: { readonly type: 'rayleigh' | 'rician'; readonly dopplerHz: Hz; readonly kFactorDb?: number };
      readonly multipath?: readonly { readonly delayS: number; readonly gainDb: number }[];
    };

/**
 * A simulated station. Its broadcast is a function of scene time only: it keeps its place in its schedule and its
 * content while the receiver is tuned elsewhere, and tuning to it later lands at the right place in the content.
 */
export interface VirtualTransmitter {
  readonly id: string;
  readonly label: string;
  readonly enabled: boolean;
  /** What it is for; a display and grading hint only. */
  readonly purpose: 'station' | 'interference' | 'beacon';
  readonly centerFrequencyHz: Hz;
  /** Bandwidth the emission occupies, Hz. Used to check that it fits a reservation core and the sampled band. */
  readonly occupiedBandwidthHz: Hz;
  readonly modulation: Modulation;
  readonly content: ContentSource;
  readonly impairments?: TransmitterImpairments;
  readonly propagation: Propagation;
  /** Overrides the environment seed for this transmitter. */
  readonly seed?: number;
  /** On-air window in scene seconds; absent = always on. `periodS` repeats it. */
  readonly schedule?: { readonly startS: number; readonly stopS: number; readonly periodS?: number };
}

/**
 * What the engine is doing with a transmitter right now.
 * - rendering: on the air and inside the sampled band: audio is decoded and IQ is generated, in bounded buffers.
 * - dormant: on the air but outside the sampled band. Nothing is decoded or generated; only its timeline advances.
 * - off-air: outside its schedule.
 * - disabled.
 */
export type TransmitterActivity = 'rendering' | 'dormant' | 'off-air' | 'disabled';

/** Where a transmitter is in its content at one scene time. */
export interface ContentPosition {
  /** Asset being played; null for content with no asset (tone, silence, text, procedural) or during a gap. */
  readonly assetId: string | null;
  /** Seconds into that asset (or into the content, when there is no asset). */
  readonly offsetS: number;
  /** Index into a playlist; 0 otherwise. */
  readonly item: number;
}

export interface PhysicalSourceRef {
  readonly id: string;
  /** 'any' accepts whichever receiver the radio profile supplies. */
  readonly kind: 'hackrf' | 'rtlsdr' | 'any';
  readonly enabled: boolean;
  /** Range the environment needs the receiver to cover, Hz. */
  readonly coverHz?: readonly [Hz, Hz];
  readonly minSampleRateHz?: Hz;
}

export interface RecordedSourceRef {
  readonly id: string;
  /** SigMF recording, by a path relative to the environment document or a content address. */
  readonly uri: string;
  readonly sha256?: string;
  /** A recorded master replaces the physical receiver (reproducible hybrid). An overlay is resampled onto the master. */
  readonly role: 'master' | 'overlay';
  readonly enabled: boolean;
  readonly loop: boolean;
  /** Moves the recording in frequency before alignment, Hz. */
  readonly frequencyShiftHz?: Hz;
  readonly gainDb?: number;
}

/**
 * Noise placed inside a reservation after its content is removed.
 * - match-surrounding: density measured from the live spectrum just outside the reservation, so the floor is continuous.
 * - fixed: an authored density at the antenna port.
 * - none: leave the hole (diagnostics only).
 */
export type ReservationNoise =
  | { readonly type: 'match-surrounding'; readonly offsetDb?: number }
  | { readonly type: 'fixed'; readonly densityDbmHz: number }
  | { readonly type: 'none' };

/** Conditions a graded exercise needs inside a reservation. Checked by measurement; see `ConditionsVerdict`. */
export interface ChannelConditions {
  /** Highest acceptable residual of the removed live content, dB relative to the replacement transmitter. */
  readonly maxResidualDbc?: number;
  /** Signal-to-noise ratio the scenario was authored for, dB in the transmitter's occupied bandwidth, with a tolerance. */
  readonly snrDb?: { readonly target: number; readonly toleranceDb: number };
  /** Highest acceptable fraction of clipped converter samples (physical overload). */
  readonly maxClippedFraction?: number;
}

/**
 * A fixed slice of absolute spectrum whose received content is removed and replaced with simulated content.
 *
 * Geometry. The reservation is [center - bandwidth/2, center + bandwidth/2]. Both transition bands lie INSIDE it, each
 * `transitionHz` wide. The core is the reservation less the two transitions.
 *   - Core: received content is suppressed by at least `suppressionDb`.
 *   - Transitions: suppression rises monotonically from none to full; nothing is promised about their content.
 *   - Outside the reservation: received content is preserved (see ADJACENT_PRESERVATION).
 * Authors therefore place the reservation edges in the gap between channels; the edge is the guarantee line.
 *
 * 'replacement' is one channel; 'reserved' is a range holding several transmitters. The engine treats them alike; the
 * mode states the author's intent and is shown to the operator.
 */
export interface Reservation {
  readonly id: string;
  readonly label: string;
  readonly mode: 'replacement' | 'reserved';
  readonly enabled: boolean;
  readonly centerFrequencyHz: Hz;
  readonly bandwidthHz: Hz;
  readonly transitionHz: Hz;
  /** Minimum suppression of received content in the core, dB. */
  readonly suppressionDb: number;
  readonly noise: ReservationNoise;
  /** Transmitters that live in this reservation. Each must fit inside the core. */
  readonly transmitterIds: readonly string[];
  /** Larger wins where two reservations overlap and their noise rules differ. Default 0; ties go to list order. */
  readonly priority?: number;
  readonly conditions?: ChannelConditions;
}

export interface CompositionRules {
  /** What an transmitter outside every reservation does: it is added to whatever is received there. */
  readonly outsideReservations: 'additive';
  /** Overlapping reservations are merged into one suppressed region, or rejected at validation. */
  readonly overlap: 'merge' | 'reject';
  /** Models converter overload after the sum. Off by default when a physical source is present. */
  readonly limiter: boolean;
  /** Thermal noise added by the environment when there is no physical or recorded master. */
  readonly simulatedFrontEnd?: { readonly noiseFigureDb: number; readonly fullScaleDbm: Dbm; readonly bits: number };
}

export interface RfEnvironment {
  readonly schema: 'rftk-rf-environment/1';
  readonly id: string;
  readonly name: string;
  readonly timeline: {
    /** Seed for every random process that has no seed of its own. */
    readonly seed: number;
    /** Scene time of master sample 0, seconds. */
    readonly originS: number;
  };
  readonly physicalSources: readonly PhysicalSourceRef[];
  readonly recordedSources: readonly RecordedSourceRef[];
  /** Reusable content, stored once. */
  readonly assets: readonly ContentAsset[];
  readonly transmitters: readonly VirtualTransmitter[];
  readonly reservations: readonly Reservation[];
  readonly composition: CompositionRules;
}

/** How an environment is composed, which decides the default grading approach. */
export type EnvironmentKind = 'simulated' | 'hybrid-replacement' | 'hybrid-additive' | 'recorded-hybrid' | 'live-only';

// ---- Reservations on a master grid -------------------------------------------------------------------------------------

export interface MasterGrid {
  readonly sampleRateHz: Hz;
  readonly centerFrequencyHz: Hz;
  /** Part of the sampled band that is usable (clear of the anti-alias filter), 0..1. */
  readonly usableFraction: number;
}

/**
 * State of one reservation on the current grid.
 * - active: the whole reservation is inside the usable band.
 * - partial: the core is inside, but a transition is cut by the band edge. Suppression holds; the cut edge has no
 *   transition left, so nothing is promised outside it (it is outside the usable band anyway).
 * - out-of-band: part of the core is outside the usable band. Suppression and transmitters are applied only where sampled;
 *   conditions cannot be met, so grading is suspended for it.
 * - inactive: nothing of it is sampled, or it is disabled. It costs nothing.
 */
export type ReservationState = 'active' | 'partial' | 'out-of-band' | 'inactive';

/** One suppressed region after merging, in absolute Hz, clipped to the usable band. */
export interface SuppressedRegion {
  readonly loHz: Hz;
  readonly hiHz: Hz;
  /** Fully suppressed part. */
  readonly coreLoHz: Hz;
  readonly coreHiHz: Hz;
  /** Transition actually available at each edge, Hz (0 where the band edge cut it). */
  readonly transitionLoHz: Hz;
  readonly transitionHiHz: Hz;
  readonly suppressionDb: number;
  readonly reservationIds: readonly string[];
  /** Noise rule of the highest-priority member. */
  readonly noise: ReservationNoise;
}

export interface ResolvedReservations {
  readonly regions: readonly SuppressedRegion[];
  readonly states: Readonly<Record<string, ReservationState>>;
}

// ---- Measured conditions and sessions ------------------------------------------------------------------------------------

export interface MeasuredConditions {
  readonly reservationId: string;
  readonly state: ReservationState;
  readonly residualDbc: number | null;
  readonly snrDb: number | null;
  readonly clippedFraction: number | null;
}

/**
 * - met: every stated condition was measured and is inside tolerance.
 * - not-met: a condition was measured outside tolerance. Grading is suspended and the reasons are shown.
 * - unverifiable: a condition could not be measured. Grading is suspended.
 */
export interface ConditionsVerdict {
  readonly state: 'met' | 'not-met' | 'unverifiable';
  readonly reasons: readonly string[];
}

/** A change made while a session runs, stamped with the master sample it took effect at. */
export type SessionEvent =
  | { readonly atSample: SampleIndex; readonly kind: 'reservation'; readonly id: string; readonly enabled: boolean }
  | { readonly atSample: SampleIndex; readonly kind: 'contributor'; readonly id: string; readonly enabled: boolean }
  | { readonly atSample: SampleIndex; readonly kind: 'control'; readonly path: string; readonly value: number | string | boolean }
  | { readonly atSample: SampleIndex; readonly kind: 'discontinuity'; readonly cause: string; readonly lostSamples: SampleIndex | null }
  | { readonly atSample: SampleIndex; readonly kind: 'grading'; readonly reservationId: string; readonly verdict: ConditionsVerdict };

/** Everything needed to replay a session: the scene, what happened, and where the original hardware IQ is kept. */
export interface SessionRecord {
  readonly schema: 'rftk-session/1';
  /**
   * - compact-simulated: no hardware took part. The record holds no IQ at all: the scene, seeds, asset hashes and control
   *   events regenerate it exactly. A few kilobytes plus the assets.
   * - hardware-iq: a receiver took part. Replay needs the recorded hardware IQ listed in `hardwareRecordings`.
   */
  readonly kind: 'compact-simulated' | 'hardware-iq';
  /** Assets the scene uses, by hash. A portable package may carry the bytes too, each stored once. */
  readonly assets: readonly { readonly id: string; readonly sha256: string; readonly bytes?: number; readonly packaged: boolean }[];
  readonly environment: RfEnvironment;
  readonly environmentSha256: string;
  /** Engine build and configuration; bit-identical replay is promised only for the same build and configuration. */
  readonly engine: { readonly build: string; readonly backend: string; readonly blockSamples: number };
  readonly grid: MasterGrid;
  readonly calibration: readonly CalibrationProfile[];
  readonly events: readonly SessionEvent[];
  /** The untouched hardware IQ, recorded before any suppression or mixing. Empty for a compact session. */
  readonly hardwareRecordings: readonly { readonly sourceId: string; readonly uri: string; readonly sha256?: string }[];
  /** True when the composite stream held synthetic content at any time. Copied into every recording made from it. */
  readonly containsSynthetic: boolean;
  readonly continuity?: ContinuityReport;
}
