import { fail } from './errors';
import { MAX_LINE, METADATA_ORDER, checkMetadata, checkRecord, checkText, isDataKeyword, isNumberKeyword, isReceiveFreq, isUtc, isVersion2Keyword } from './rules';
import { formatTime, parseTime } from './time';
import type { Metadata, Observation, TdmMessage } from './types';

/** Fixed-point with `places` decimals, or floating-point when that needs more than 16 digits. */
function fixed(value: number, places: number): string {
  const text = value.toFixed(places).replace(/^-(?=[0.]+$)/, '');
  return text.replace(/\D/g, '').length <= 16 && !text.includes('e') ? text : value.toExponential(15);
}

function format(metadata: Metadata, o: Observation, offset: number): string {
  if (!isNumberKeyword(o.keyword)) {
    if (typeof o.value !== 'string') fail('value', `${o.keyword} takes the value as text`);
    return checkText(o.value, o.keyword);
  }
  const value = o.value;
  if (typeof value !== 'number' || !Number.isFinite(value)) fail('value', `${o.keyword}: ${value} is not a number`);
  if (o.keyword.startsWith('ANGLE_')) {
    if (!(value >= -180 && value < 360)) fail('value', `${o.keyword}: ${value} is not from -180 up to 360 degrees`);
    const text = fixed(value, 4);
    // Rounding can reach 360, which the range excludes.
    return text === '360.0000' ? '0.0000' : text;
  }
  if (isReceiveFreq(o.keyword)) return fixed(value - offset, 3);
  if (o.keyword.startsWith('TRANSMIT_FREQ_')) return fixed(value, 3);
  if (o.keyword === 'CARRIER_POWER' || o.keyword === 'PC_N0') return fixed(value, 2);
  if (o.keyword === 'DOPPLER_INSTANTANEOUS') return fixed(value, 9);
  // RANGE: a millimeter in km. Seconds and range units keep all their digits.
  return (metadata.RANGE_UNITS ?? 'km').toLowerCase() === 'km' ? fixed(value, 6) : value.toExponential(15);
}

/**
 * Writes a message in key-value form with line feeds, or throws a `TdmError`. The message written is
 * always version 2.0, also when `version` is 1.0. A 1.0 message with a keyword new in version 2 is refused.
 */
export function writeTdm(message: TdmMessage): string {
  const lines: string[] = [];
  const push = (line: string) => {
    if (line.length > MAX_LINE) fail('line', `a line of ${line.length} characters is longer than ${MAX_LINE}: ${line.slice(0, 40)}`);
    lines.push(line);
  };
  const set = (key: string, value: string) => push(`${key} = ${checkText(value, key)}`);
  const comments = (list: string[] = []) => { for (const c of list) push(`COMMENT ${checkText(c, 'COMMENT', undefined, true)}`); };

  const version = message.version ?? '2.0';
  if (version !== '1.0' && version !== '2.0') fail('value', `version ${version} is not supported`);
  if (version === '1.0') {
    const added = message.segments.flatMap((s) => [...Object.keys(s.metadata), ...s.observations.map((o) => o.keyword)]).find(isVersion2Keyword);
    if (added) fail('value', `${added} is new in version 2, and the message says version 1.0`);
  }
  set('CCSDS_TDM_VERS', '2.0');
  comments(message.comments);
  set('CREATION_DATE', formatTime(message.creationDate));
  set('ORIGINATOR', message.originator);
  if (message.messageId !== undefined) set('MESSAGE_ID', message.messageId);
  if (!message.segments.length) fail('structure', 'a message needs at least one segment');

  for (const segment of message.segments) {
    const { metadata, observations } = segment;
    checkMetadata(metadata, () => undefined);
    if (!observations.length) fail('structure', 'a segment needs at least one data record');
    push('');
    push('META_START');
    comments(segment.comments);
    for (const key of METADATA_ORDER) if (metadata[key] !== undefined) set(key, metadata[key]);
    push('META_STOP');
    push('');
    push('DATA_START');
    comments(segment.dataComments);
    const last = new Map<string, string>();
    const offset = Number(metadata.FREQ_OFFSET ?? 0);
    for (const o of observations) {
      if (!isDataKeyword(o.keyword)) fail('keyword', `${o.keyword} is not a data keyword`);
      const time = formatTime(o.time, o.leapSecond);
      const text = format(metadata, o, offset);
      checkRecord(metadata, o.keyword, text, parseTime(time, isUtc(metadata)), last);
      push(`${o.keyword} = ${time} ${text}`);
    }
    push('DATA_STOP');
  }
  return `${lines.join('\n')}\n`;
}
