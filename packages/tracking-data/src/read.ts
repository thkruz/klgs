import { fail } from './errors';
import { MAX_LINE, METADATA_ORDER, checkMetadata, checkRecord, isDataKeyword, isNumberKeyword, isReceiveFreq, isUtc } from './rules';
import { parseTime } from './time';
import type { Metadata, MetadataKeyword, Observation, TdmMessage, TdmSegment } from './types';

export const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

export interface ReadOptions {
  /** Longer input is refused before it is split into lines. */
  maxBytes?: number;
}

interface Line {
  n: number;
  /** The keyword, or COMMENT. */
  key: string;
  /** Text after the equals sign, or of the comment. Absent for a keyword alone on its line. */
  value?: string;
}

const HEADER = ['CCSDS_TDM_VERS', 'CREATION_DATE', 'ORIGINATOR', 'MESSAGE_ID'];

/** The indexed rows of table 3-3: their keywords come in any order among themselves (3.3.1.10). */
const INDEXED = /^(PARTICIPANT|PATH|EPHEMERIS_NAME|TRANSMIT_DELAY|RECEIVE_DELAY)_[1-5]$/;
const rowOf = (key: MetadataKeyword) => {
  const stem = INDEXED.exec(key)?.[1];
  return METADATA_ORDER.findIndex((k) => (stem ? INDEXED.exec(k)?.[1] === stem : k === key));
};

function split(text: string): Line[] {
  const out: Line[] = [];
  // 4.2.11: CR, LF, CR LF or LF CR ends a line.
  text.split(/\r\n|\n\r|\r|\n/).forEach((raw, i) => {
    const n = i + 1;
    if (raw.length > MAX_LINE) fail('line', `longer than ${MAX_LINE} characters`, n);
    if (/[^\x20-\x7e]/.test(raw)) fail('line', 'only printable ASCII and blanks are allowed, and no tabs', n);
    // 4.2.9: trailing blanks do not count, so COMMENT alone is an empty comment.
    const comment = /^ *COMMENT(?: (.*))?$/.exec(raw);
    if (comment) { out.push({ n, key: 'COMMENT', value: (comment[1] ?? '').trimEnd() }); return; }
    const line = raw.trim();
    if (!line) return;
    const m = /^([A-Z][A-Z0-9_]*)(?: *= *(.*))?$/.exec(line) ?? fail('syntax', `"${line.slice(0, 40)}" is not KEYWORD = value`, n);
    if (m[2] === '') fail('syntax', `${m[1]} has no value`, n);
    out.push({ n, key: m[1]!, value: m[2] });
  });
  return out;
}

/** Reads a message in key-value form, or throws a `TdmError` with the line number. */
export function readTdm(text: string, options: ReadOptions = {}): TdmMessage {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  // One character is one byte in a valid message.
  if (text.length > maxBytes) fail('size', `the input is longer than ${maxBytes} bytes`);
  const lines = split(text);
  const end = text.split(/\r\n|\n\r|\r|\n/).length;
  let at = 0;
  const next = (what: string): Line => lines[at++] ?? fail('structure', `the message ends before ${what}`, end);
  const comments = (): string[] => {
    const list: string[] = [];
    while (lines[at]?.key === 'COMMENT' && lines[at]!.value !== undefined) list.push(lines[at++]!.value!);
    return list;
  };
  const marker = (key: string) => {
    const line = next(key);
    if (line.key !== key || line.value !== undefined) fail('structure', `expected ${key}`, line.n);
  };
  const assignment = (key: string): string => {
    const line = next(key);
    if (line.key !== key || line.value === undefined) fail('structure', `expected ${key} = value`, line.n);
    return line.value;
  };

  const version = assignment(HEADER[0]!);
  if (version !== '1.0' && version !== '2.0') fail('value', `version ${version} is not supported`, lines[at - 1]!.n);
  const headerComments = comments();
  const created = assignment(HEADER[1]!);
  // `creationDate` is a number, which cannot keep second 60, so that second is refused here.
  const creationDate = parseTime(created, false, lines[at - 1]!.n).ms;
  const originator = assignment(HEADER[2]!);
  const message: TdmMessage = { version, comments: headerComments, creationDate, originator, segments: [] };
  if (lines[at]?.key === 'MESSAGE_ID') message.messageId = assignment(HEADER[3]!);

  do {
    marker('META_START');
    const segmentComments = comments();
    const metadata: Metadata = {};
    const where = new Map<MetadataKeyword, number>();
    let position = -1;
    let stop = next('META_STOP');
    for (; stop.key !== 'META_STOP'; stop = next('META_STOP')) {
      const key = stop.key as MetadataKeyword;
      const row = rowOf(key);
      if (stop.key === 'COMMENT') fail('structure', 'a comment is allowed only right after META_START', stop.n);
      if (stop.value === undefined) fail('structure', `${stop.key} is not expected here`, stop.n);
      if (row < 0) fail('keyword', `${stop.key} is not a metadata keyword`, stop.n);
      if (row < position || Object.hasOwn(metadata, key)) fail('order', `${key} is repeated or out of the order of table 3-3`, stop.n);
      position = row;
      metadata[key] = stop.value;
      where.set(key, stop.n);
    }
    if (stop.value !== undefined) fail('structure', 'META_STOP takes no value', stop.n);
    const stopLine = stop.n;
    checkMetadata(metadata, (key) => (key === undefined ? stopLine : where.get(key)));

    marker('DATA_START');
    const utc = isUtc(metadata);
    const segment: TdmSegment = { comments: segmentComments, metadata, dataComments: comments(), observations: [], utc };
    const offset = Number(metadata.FREQ_OFFSET ?? 0);
    const last = new Map<string, string>();
    let line = next('DATA_STOP');
    for (; line.key !== 'DATA_STOP'; line = next('DATA_STOP')) {
      const { key, value, n } = line;
      if (key === 'COMMENT') fail('structure', 'a comment is allowed only right after DATA_START', n);
      if (value === undefined) fail('structure', `${key} is not expected here`, n);
      if (!isDataKeyword(key)) fail('keyword', `${key} is not a data keyword`, n);
      const parts = value.split(/ +/);
      if (parts.length !== 2) fail('syntax', `${key} takes a time tag and one value`, n);
      const tag = parseTime(parts[0]!, utc, n);
      const number = checkRecord(metadata, key, parts[1]!, tag, last, n);
      const sum = number + (isReceiveFreq(key) ? offset : 0);
      if (isNumberKeyword(key) && !Number.isFinite(sum)) fail('value', `${key}: ${parts[1]} plus FREQ_OFFSET is not finite`, n);
      const observation: Observation = { time: tag.ms, keyword: key, value: isNumberKeyword(key) ? sum : parts[1]! };
      if (tag.leapSecond) observation.leapSecond = true;
      segment.observations.push(observation);
    }
    if (line.value !== undefined) fail('structure', 'DATA_STOP takes no value', line.n);
    if (!segment.observations.length) fail('structure', 'a data section needs at least one record', line.n);
    message.segments.push(segment);
  } while (at < lines.length);
  return message;
}
