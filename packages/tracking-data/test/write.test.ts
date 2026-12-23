import { describe, expect, it } from 'vitest';
import { TdmError, readTdm, writeTdm, type DataKeyword, type Metadata, type Observation, type TdmMessage } from '../src';

const t = Date.UTC(2031, 2, 5, 9, 41);
const meta: Metadata = { TIME_SYSTEM: 'UTC', PARTICIPANT_1: 'EXAMPLESAT', PARTICIPANT_2: 'STATION-A', MODE: 'SEQUENTIAL', PATH: '1,2', ANGLE_TYPE: 'AZEL' };
const obs = (keyword: DataKeyword, value: number | string, time = t): Observation => ({ time, keyword, value });
const message = (observations: Observation[] = [obs('ANGLE_1', 1)], metadata: Metadata = meta): TdmMessage =>
  ({ creationDate: t, originator: 'EXAMPLE', segments: [{ metadata, observations }] });

function codeOf(run: () => unknown): string {
  try { run(); } catch (e) { if (e instanceof TdmError) return e.code; throw e; }
  return 'accepted';
}
const data = (m: TdmMessage) => writeTdm(m).split('\n').filter((l) => / = 2031-.* /.test(l)).map((l) => l.split(' ').at(-1));

describe('writeTdm', () => {
  it('writes each keyword with its digits', () => {
    const list: [DataKeyword, number, string][] = [
      ['ANGLE_1', -180, '-180.0000'], ['ANGLE_2', 45.123456, '45.1235'], ['RECEIVE_FREQ', 2200041250.12549, '2200041250.125'],
      ['RECEIVE_FREQ_1', 2200000000, '2200000000.000'], ['CARRIER_POWER', -130.456, '-130.46'], ['PC_N0', 50, '50.00'],
      ['TRANSMIT_FREQ_1', 2.2e9, '2200000000.000'], ['RANGE', 1234.5, '1234.500000'], ['DOPPLER_INSTANTANEOUS', -1.25, '-1.250000000'],
    ];
    expect(data(message(list.map(([k, v]) => obs(k, v))))).toEqual(list.map((l) => l[2]));
  });

  it('round trips every keyword and several segments', () => {
    const m: TdmMessage = {
      version: '2.0', comments: ['  spaced  comment'], creationDate: t, originator: 'EXAMPLE', messageId: 'm 1',
      segments: [
        { comments: ['a'], metadata: meta, dataComments: ['b', ''], utc: true, observations: [
          obs('ANGLE_1', 12.5), obs('ANGLE_2', 3.25), obs('RECEIVE_FREQ', 2200000001.5), obs('CARRIER_POWER', -120.25), obs('PC_N0', 44.5),
          obs('TRANSMIT_FREQ_1', 2.2e9), obs('ANGLE_1', 13, t + 1000.5),
        ] },
        { comments: [], metadata: { ...meta, RANGE_UNITS: 's' }, dataComments: [], utc: true, observations: [
          obs('RANGE', 0.00123456789), obs('DOPPLER_INSTANTANEOUS', 1.5), obs('TEMPERATURE', '293.150'), obs('RECEIVE_PHASE_CT_1', '123456789012.3456'),
        ] },
      ],
    };
    const text = writeTdm(m);
    expect(readTdm(text)).toEqual(m);
    expect(writeTdm(readTdm(text))).toBe(text);
  });

  it('takes FREQ_OFFSET off the receive frequency', () => {
    const m = message([obs('RECEIVE_FREQ', 8400000123.456)], { ...meta, FREQ_OFFSET: '8400000000' });
    expect(data(m)).toEqual(['123.456']);
    expect(readTdm(writeTdm(m)).segments[0]!.observations[0]!.value).toBeCloseTo(8400000123.456, 3);
  });

  it('puts metadata in the order of the book', () => {
    const text = writeTdm(message(undefined, { ANGLE_TYPE: 'AZEL', PARTICIPANT_1: 'X', TIME_SYSTEM: 'UTC' }));
    expect(text).toContain('META_START\nTIME_SYSTEM = UTC\nPARTICIPANT_1 = X\nANGLE_TYPE = AZEL\nMETA_STOP');
  });

  it('writes and checks a leap second', () => {
    const next = Date.UTC(2031, 0, 1);
    const m = message([obs('ANGLE_1', 1, next - 1000), { ...obs('ANGLE_1', 2, next + 500), leapSecond: true }, obs('ANGLE_1', 3, next)]);
    expect(writeTdm(m)).toContain('2030-12-31T23:59:60.500 2.0000');
    expect(readTdm(writeTdm(m)).segments[0]!.observations).toEqual(m.segments[0]!.observations);
    expect(codeOf(() => writeTdm(message([{ ...obs('ANGLE_1', 1), leapSecond: true }])))).toBe('time');
  });

  it('keeps an angle that rounds to 360 inside the range', () => {
    expect(data(message([obs('ANGLE_1', 359.99999)]))).toEqual(['0.0000']);
  });

  it('refuses what the book does not allow', () => {
    const one = (keyword: DataKeyword, value: number | string, metadata: Metadata = meta) => () => writeTdm(message([obs(keyword, value)], metadata));
    const withMeta = (extra: Record<string, string | undefined>) => () => writeTdm(message(undefined, { ...meta, ...extra } as Metadata));
    const cases: [string, () => unknown, string][] = [
      ['no TIME_SYSTEM', withMeta({ TIME_SYSTEM: undefined }), 'metadata'],
      ['no participant', one('CARRIER_POWER', 1, { TIME_SYSTEM: 'UTC' }), 'metadata'],
      ['angles without ANGLE_TYPE', withMeta({ ANGLE_TYPE: undefined }), 'metadata'],
      ['RADEC without a frame', withMeta({ ANGLE_TYPE: 'RADEC' }), 'metadata'],
      ['PATH to a missing participant', withMeta({ PATH: '3,2' }), 'metadata'],
      ['PATH_1 with SEQUENTIAL', withMeta({ PATH_1: '1,2' }), 'metadata'],
      ['correction without CORRECTIONS_APPLIED', withMeta({ CORRECTION_RANGE: '1.0' }), 'metadata'],
      ['INTERPOLATION without a degree', withMeta({ INTERPOLATION: 'LINEAR' }), 'metadata'],
      ['transmit frequency of a missing participant', one('TRANSMIT_FREQ_3', 1), 'metadata'],
      ['bad MODE', withMeta({ MODE: 'PARALLEL' }), 'value'],
      ['zero integration interval', withMeta({ INTEGRATION_INTERVAL: '0' }), 'value'],
      ['unknown metadata keyword', withMeta({ STATION: 'x' }), 'keyword'],
      ['non-ASCII value', withMeta({ PARTICIPANT_1: 'caf\u00e9' }), 'line'],
      ['long line', withMeta({ TRACK_ID: 'x'.repeat(250) }), 'line'],
      ['STOP before START', withMeta({ START_TIME: '2031-01-02T00:00:00', STOP_TIME: '2031-01-01T00:00:00' }), 'order'],
      ['azimuth of 360', one('ANGLE_1', 360), 'value'],
      ['elevation below -180', one('ANGLE_2', -180.1), 'value'],
      ['not a number', one('PC_N0', NaN), 'value'],
      ['negative transmit frequency', one('TRANSMIT_FREQ_1', -1), 'value'],
      ['text for a number keyword', one('PC_N0', '1'), 'value'],
      ['number for a text keyword', one('STEC', 1), 'value'],
      ['unknown data keyword', one('HEIGHT' as DataKeyword, 1), 'keyword'],
      ['no observations', () => writeTdm(message([])), 'structure'],
      ['no segments', () => writeTdm({ ...message(), segments: [] }), 'structure'],
      ['time out of order', () => writeTdm(message([obs('ANGLE_1', 1, t + 1), obs('ANGLE_1', 1)])), 'order'],
      ['time repeated', () => writeTdm(message([obs('ANGLE_1', 1), obs('ANGLE_1', 2)])), 'order'],
      ['empty originator', () => writeTdm({ ...message(), originator: '' }), 'value'],
      ['line break in a comment', () => writeTdm({ ...message(), comments: ['a\nb'] }), 'line'],
    ];
    for (const [name, run, code] of cases) expect([name, codeOf(run)]).toEqual([name, code]);
  });

  it('lets different keywords share a time and go back to an earlier one', () => {
    expect(codeOf(() => writeTdm(message([obs('ANGLE_1', 1, t + 1000), obs('ANGLE_2', 1), obs('ANGLE_2', 1, t + 1000)])))).toBe('accepted');
  });
});
