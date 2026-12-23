// Keyword lists of CCSDS 503.0-B-2 tables 3-3 and 3-5, and the message types.

export type Index = 1 | 2 | 3 | 4 | 5;

export type MetadataKeyword =
  | 'TRACK_ID' | 'DATA_TYPES' | 'TIME_SYSTEM' | 'START_TIME' | 'STOP_TIME' | `PARTICIPANT_${Index}` | 'MODE' | 'PATH' | 'PATH_1' | 'PATH_2'
  | `EPHEMERIS_NAME_${Index}` | 'TRANSMIT_BAND' | 'RECEIVE_BAND' | 'TURNAROUND_NUMERATOR' | 'TURNAROUND_DENOMINATOR' | 'TIMETAG_REF'
  | 'INTEGRATION_INTERVAL' | 'INTEGRATION_REF' | 'FREQ_OFFSET' | 'RANGE_MODE' | 'RANGE_MODULUS' | 'RANGE_UNITS' | 'ANGLE_TYPE'
  | 'REFERENCE_FRAME' | 'INTERPOLATION' | 'INTERPOLATION_DEGREE' | 'DOPPLER_COUNT_BIAS' | 'DOPPLER_COUNT_SCALE' | 'DOPPLER_COUNT_ROLLOVER'
  | `TRANSMIT_DELAY_${Index}` | `RECEIVE_DELAY_${Index}` | 'DATA_QUALITY' | `CORRECTION_${CorrectionKind}` | 'CORRECTIONS_APPLIED';

type CorrectionKind =
  | 'ANGLE_1' | 'ANGLE_2' | 'DOPPLER' | 'MAG' | 'RANGE' | 'RCS' | 'RECEIVE' | 'TRANSMIT' | 'ABERRATION_YEARLY' | 'ABERRATION_DIURNAL';

/** Data keywords whose values this library reads as numbers. */
export type NumberKeyword =
  | 'ANGLE_1' | 'ANGLE_2' | 'CARRIER_POWER' | 'DOPPLER_INSTANTANEOUS' | 'PC_N0' | 'RANGE'
  | 'RECEIVE_FREQ' | `RECEIVE_FREQ_${Index}` | `TRANSMIT_FREQ_${Index}`;

/** The other data keywords of the book. Their values are kept as written. */
export type TextKeyword =
  | 'CLOCK_BIAS' | 'CLOCK_DRIFT' | 'DOPPLER_COUNT' | 'DOPPLER_INTEGRATED' | 'DOR' | 'MAG' | 'PR_N0' | 'PRESSURE' | 'RCS'
  | `RECEIVE_PHASE_CT_${Index}` | 'RHUMIDITY' | 'STEC' | 'TEMPERATURE' | `TRANSMIT_FREQ_RATE_${Index}`
  | `TRANSMIT_PHASE_CT_${Index}` | 'TROPO_DRY' | 'TROPO_WET' | 'VLBI_DELAY';

export type DataKeyword = NumberKeyword | TextKeyword;

/** Values are the text after the equals sign. The writer puts the keywords in the order of the book. */
export type Metadata = Partial<Record<MetadataKeyword, string>>;

export interface Observation {
  /** UTC in ms since 1970. In a segment that is not UTC it is the time tag read as written, with no conversion. */
  time: number;
  keyword: DataKeyword;
  /** A number for a `NumberKeyword` (a receive frequency includes FREQ_OFFSET), the text for a `TextKeyword`. */
  value: number | string;
  /** The time tag is in second 60. `time` is then the same as in the first second of the next day. */
  leapSecond?: boolean;
}

export interface TdmSegment {
  comments?: string[];
  metadata: Metadata;
  dataComments?: string[];
  observations: Observation[];
  /** Set by the reader: false when TIME_SYSTEM is not UTC, so `time` is not interpreted. The writer ignores it. */
  utc?: boolean;
}

export interface TdmMessage {
  /** The default is 2.0. */
  version?: '1.0' | '2.0';
  comments?: string[];
  /** UTC in ms since 1970. */
  creationDate: number;
  originator: string;
  messageId?: string;
  segments: TdmSegment[];
}
