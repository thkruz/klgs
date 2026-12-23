// What the writer and the reader both check: keywords, values and the metadata a data keyword needs.
import { fail } from './errors';
import { parseTime, type TimeTag } from './time';
import type { DataKeyword, Metadata, MetadataKeyword } from './types';

export const MAX_LINE = 254;

const numbered = <T extends string>(stem: T) => ([1, 2, 3, 4, 5] as const).map((n) => `${stem}_${n}` as const);

/** Table 3-3, in its fixed order. */
export const METADATA_ORDER: readonly MetadataKeyword[] = [
  'TRACK_ID', 'DATA_TYPES', 'TIME_SYSTEM', 'START_TIME', 'STOP_TIME', ...numbered('PARTICIPANT'), 'MODE', 'PATH', 'PATH_1', 'PATH_2',
  ...numbered('EPHEMERIS_NAME'), 'TRANSMIT_BAND', 'RECEIVE_BAND', 'TURNAROUND_NUMERATOR', 'TURNAROUND_DENOMINATOR', 'TIMETAG_REF',
  'INTEGRATION_INTERVAL', 'INTEGRATION_REF', 'FREQ_OFFSET', 'RANGE_MODE', 'RANGE_MODULUS', 'RANGE_UNITS', 'ANGLE_TYPE', 'REFERENCE_FRAME',
  'INTERPOLATION', 'INTERPOLATION_DEGREE', 'DOPPLER_COUNT_BIAS', 'DOPPLER_COUNT_SCALE', 'DOPPLER_COUNT_ROLLOVER',
  ...numbered('TRANSMIT_DELAY'), ...numbered('RECEIVE_DELAY'), 'DATA_QUALITY',
  'CORRECTION_ANGLE_1', 'CORRECTION_ANGLE_2', 'CORRECTION_DOPPLER', 'CORRECTION_MAG', 'CORRECTION_RANGE', 'CORRECTION_RCS',
  'CORRECTION_RECEIVE', 'CORRECTION_TRANSMIT', 'CORRECTION_ABERRATION_YEARLY', 'CORRECTION_ABERRATION_DIURNAL', 'CORRECTIONS_APPLIED',
];

const NUMBER_KEYWORDS = new Set<string>([
  'ANGLE_1', 'ANGLE_2', 'CARRIER_POWER', 'DOPPLER_INSTANTANEOUS', 'PC_N0', 'RANGE', 'RECEIVE_FREQ', ...numbered('RECEIVE_FREQ'), ...numbered('TRANSMIT_FREQ'),
]);

const DATA_KEYWORDS = new Set<string>([
  ...NUMBER_KEYWORDS, 'CLOCK_BIAS', 'CLOCK_DRIFT', 'DOPPLER_COUNT', 'DOPPLER_INTEGRATED', 'DOR', 'MAG', 'PR_N0', 'PRESSURE', 'RCS',
  ...numbered('RECEIVE_PHASE_CT'), 'RHUMIDITY', 'STEC', 'TEMPERATURE', ...numbered('TRANSMIT_FREQ_RATE'), ...numbered('TRANSMIT_PHASE_CT'),
  'TROPO_DRY', 'TROPO_WET', 'VLBI_DELAY',
]);

/** Keywords new in version 2 of the book (1.2.6.6): phase, magnitude, cross section, Doppler counts and their metadata. */
export const isVersion2Keyword = (k: string) => /^((RECEIVE|TRANSMIT)_PHASE_CT_[1-5]|MAG|RCS|DOPPLER_COUNT(_BIAS|_SCALE|_ROLLOVER)?|CORRECTION_(MAG|RCS))$/.test(k);

export const isNumberKeyword = (k: string) => NUMBER_KEYWORDS.has(k);
export const isDataKeyword = (k: string): k is DataKeyword => DATA_KEYWORDS.has(k);
export const isReceiveFreq = (k: string) => /^RECEIVE_FREQ(_[1-5])?$/.test(k);

/** A text value or comment as one line can hold it. */
export function checkText(value: string, what: string, line?: number, comment = false): string {
  if (typeof value !== 'string' || !/^[\x20-\x7e]*$/.test(value)) fail('line', `${what}: only printable ASCII is allowed`, line);
  if (!comment && (!value || value.trim() !== value)) fail('value', `${what}: the value is empty or has blanks around it`, line);
  return value;
}

/** Integer, fixed-point or floating-point notation of 4.3.2 to 4.3.5. */
export function parseNumber(text: string, what: string, line?: number): number {
  const fixed = /^[+-]?(\d+)(?:\.(\d+))?$/.exec(text);
  const float = /^[+-]?\d\.(\d{0,15})[eE][+-]?\d+$/.test(text);
  const value = Number(text);
  if (!(float || (fixed && fixed[1]!.length + (fixed[2]?.length ?? 0) <= 16)) || !Number.isFinite(value)) fail('value', `${what}: "${text}" is not a number the book allows`, line);
  return value;
}

/** 4.3.11: a phase is a real number of any number of digits, with no exponent. The text is what is kept. */
function parsePhase(text: string, what: string, line?: number): number {
  if (!/^[+-]?\d+(\.\d+)?$/.test(text)) fail('value', `${what}: "${text}" is not a phase the book allows`, line);
  return Number(text);
}

/** 4.3.7 and 4.3.8: case does not matter, and an underscore is a blank. */
const plain = (value: string | undefined) => value?.toUpperCase().replace(/[_ ]+/g, ' ');

export const isUtc = (metadata: Metadata) => plain(metadata.TIME_SYSTEM) === 'UTC';

const CHOICES: Partial<Record<MetadataKeyword, string[]>> = {
  MODE: ['SEQUENTIAL', 'SINGLE DIFF'],
  TIMETAG_REF: ['TRANSMIT', 'RECEIVE'],
  INTEGRATION_REF: ['START', 'MIDDLE', 'END'],
  RANGE_MODE: ['COHERENT', 'CONSTANT', 'ONE WAY'],
  RANGE_UNITS: ['KM', 'S', 'RU'],
  DOPPLER_COUNT_ROLLOVER: ['YES', 'NO'],
  DATA_QUALITY: ['RAW', 'VALIDATED', 'DEGRADED'],
  CORRECTIONS_APPLIED: ['YES', 'NO'],
};
const NUMERIC = /^(FREQ_OFFSET|INTEGRATION_INTERVAL|RANGE_MODULUS|DOPPLER_COUNT_(BIAS|SCALE)|INTERPOLATION_DEGREE|TURNAROUND_|TRANSMIT_DELAY_|RECEIVE_DELAY_|CORRECTION_)/;
const INTEGER = /^(TURNAROUND_|DOPPLER_COUNT_SCALE|INTERPOLATION_DEGREE)/;
const POSITIVE = /^(INTEGRATION_INTERVAL|DOPPLER_COUNT_(BIAS|SCALE))$/;
const NOT_NEGATIVE = /^(RANGE_MODULUS|TRANSMIT_DELAY_|RECEIVE_DELAY_)/;

export function checkMetadata(metadata: Metadata, lineOf: (keyword?: MetadataKeyword) => number | undefined): void {
  for (const [key, value] of Object.entries(metadata) as [MetadataKeyword, string][]) {
    if (value === undefined) continue;
    const line = lineOf(key);
    if (!METADATA_ORDER.includes(key)) fail('keyword', `${key} is not a metadata keyword`, line);
    checkText(value, key, line);
    const choices = CHOICES[key];
    if (choices && !choices.includes(plain(value)!)) fail('value', `${key}: "${value}" is not one of ${choices.join(', ')}`, line);
    if (NUMERIC.test(key)) {
      const n = parseNumber(value, key, line);
      if ((INTEGER.test(key) && !Number.isInteger(n)) || (POSITIVE.test(key) && n <= 0) || (NOT_NEGATIVE.test(key) && n < 0)) fail('value', `${key}: ${value} is out of range`, line);
    }
    if (/^PATH/.test(key)) {
      if (!/^[1-5](,[1-5])*$/.test(value)) fail('value', `${key}: "${value}" is not a list of participant numbers`, line);
      for (const n of value.split(',')) if (!metadata[`PARTICIPANT_${n}` as MetadataKeyword]) fail('metadata', `${key} names PARTICIPANT_${n}, which is missing`, line);
    }
  }
  const at = lineOf();
  if (!metadata.TIME_SYSTEM) fail('metadata', 'TIME_SYSTEM is mandatory', at);
  if (!numbered('PARTICIPANT').some((k) => metadata[k])) fail('metadata', 'PARTICIPANT_n is mandatory', at);
  const mode = plain(metadata.MODE);
  if (mode === 'SEQUENTIAL' && (metadata.PATH_1 || metadata.PATH_2)) fail('metadata', 'MODE SEQUENTIAL takes PATH, not PATH_1 or PATH_2', at);
  if (mode === 'SINGLE DIFF' && metadata.PATH) fail('metadata', 'MODE SINGLE_DIFF takes PATH_1 and PATH_2, not PATH', at);
  if (!metadata.CORRECTIONS_APPLIED && Object.entries(metadata).some(([k, v]) => k.startsWith('CORRECTION_') && v !== undefined)) fail('metadata', 'CORRECTION_* needs CORRECTIONS_APPLIED', at);
  if (metadata.INTERPOLATION && !metadata.INTERPOLATION_DEGREE) fail('metadata', 'INTERPOLATION needs INTERPOLATION_DEGREE', at);
  if (plain(metadata.ANGLE_TYPE) === 'RADEC' && !metadata.REFERENCE_FRAME) fail('metadata', 'ANGLE_TYPE RADEC needs REFERENCE_FRAME', at);
  const start = metadata.START_TIME === undefined ? undefined : parseTime(metadata.START_TIME, true, lineOf('START_TIME'));
  const stop = metadata.STOP_TIME === undefined ? undefined : parseTime(metadata.STOP_TIME, true, lineOf('STOP_TIME'));
  if (start && stop && stop.key < start.key) fail('order', 'STOP_TIME is before START_TIME', lineOf('STOP_TIME'));
}

/**
 * Checks one data record. `text` is its value as written and `last` holds the newest time of each
 * keyword in this data section: per keyword the times only go forward, and none repeats (3.4.10, 3.4.11).
 */
export function checkRecord(metadata: Metadata, keyword: DataKeyword, text: string, tag: TimeTag, last: Map<string, string>, line?: number): number {
  const value = /_PHASE_CT_/.test(keyword) ? parsePhase(text, keyword, line) : parseNumber(text, keyword, line);
  if (keyword === 'ANGLE_1' || keyword === 'ANGLE_2') {
    if (!metadata.ANGLE_TYPE) fail('metadata', `${keyword} needs ANGLE_TYPE`, line);
    if (!(value >= -180 && value < 360)) fail('value', `${keyword}: ${text} is not from -180 up to 360 degrees`, line);
  }
  const n = /^(?:RECEIVE_FREQ|TRANSMIT_FREQ|TRANSMIT_FREQ_RATE|RECEIVE_PHASE_CT|TRANSMIT_PHASE_CT)_([1-5])$/.exec(keyword)?.[1];
  if (n && !metadata[`PARTICIPANT_${n}` as MetadataKeyword]) fail('metadata', `${keyword} needs PARTICIPANT_${n}`, line);
  if (/^TRANSMIT_FREQ_[1-5]$/.test(keyword) && !(value > 0)) fail('value', `${keyword}: ${text} is not positive`, line);
  if (keyword === 'DOPPLER_COUNT' && !Number.isInteger(value)) fail('value', `${keyword}: ${text} is not a whole number`, line);
  if (plain(metadata.MODE) === 'SINGLE DIFF' && /^(RECEIVE_FREQ|RANGE$)/.test(keyword) && !metadata.RECEIVE_BAND) fail('metadata', `differenced ${keyword} needs RECEIVE_BAND`, line);
  const before = last.get(keyword);
  if (before !== undefined && tag.key <= before) fail('order', `${keyword}: time tags must go forward and not repeat`, line);
  last.set(keyword, tag.key);
  return value;
}
