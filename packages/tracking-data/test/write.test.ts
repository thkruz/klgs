import { readFileSync } from 'node:fs';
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

  it('round trips every metadata and data keyword', () => {
    // Typed so that a keyword missing from either list fails the type check. Both are in the order of table 3-3 or 3-5.
    const all: Required<Metadata> = {
      TRACK_ID: 'T1', DATA_TYPES: 'RANGE', TIME_SYSTEM: 'UTC', START_TIME: '2031-01-01T00:00:00', STOP_TIME: '2032-01-01T00:00:00',
      PARTICIPANT_1: 'P1', PARTICIPANT_2: 'P2', PARTICIPANT_3: 'P3', PARTICIPANT_4: 'P4', PARTICIPANT_5: 'P5',
      MODE: 'SEQUENTIAL', PATH: '1,2', PATH_1: '1,2', PATH_2: '3,1',
      EPHEMERIS_NAME_1: 'E1', EPHEMERIS_NAME_2: 'E2', EPHEMERIS_NAME_3: 'E3', EPHEMERIS_NAME_4: 'E4', EPHEMERIS_NAME_5: 'E5',
      TRANSMIT_BAND: 'S', RECEIVE_BAND: 'X', TURNAROUND_NUMERATOR: '880', TURNAROUND_DENOMINATOR: '749', TIMETAG_REF: 'RECEIVE',
      INTEGRATION_INTERVAL: '1.0', INTEGRATION_REF: 'MIDDLE', FREQ_OFFSET: '0.0', RANGE_MODE: 'COHERENT', RANGE_MODULUS: '32768.0',
      RANGE_UNITS: 'km', ANGLE_TYPE: 'AZEL', REFERENCE_FRAME: 'EME2000', INTERPOLATION: 'LINEAR', INTERPOLATION_DEGREE: '1',
      DOPPLER_COUNT_BIAS: '1.0', DOPPLER_COUNT_SCALE: '1', DOPPLER_COUNT_ROLLOVER: 'NO',
      TRANSMIT_DELAY_1: '0.1', TRANSMIT_DELAY_2: '0.2', TRANSMIT_DELAY_3: '0.3', TRANSMIT_DELAY_4: '0.4', TRANSMIT_DELAY_5: '0.5',
      RECEIVE_DELAY_1: '0.1', RECEIVE_DELAY_2: '0.2', RECEIVE_DELAY_3: '0.3', RECEIVE_DELAY_4: '0.4', RECEIVE_DELAY_5: '0.5',
      DATA_QUALITY: 'RAW', CORRECTION_ANGLE_1: '0.1', CORRECTION_ANGLE_2: '0.2', CORRECTION_DOPPLER: '0.3', CORRECTION_MAG: '0.4',
      CORRECTION_RANGE: '0.5', CORRECTION_RCS: '0.6', CORRECTION_RECEIVE: '0.7', CORRECTION_TRANSMIT: '0.8',
      CORRECTION_ABERRATION_YEARLY: '0.9', CORRECTION_ABERRATION_DIURNAL: '1.1', CORRECTIONS_APPLIED: 'YES',
    };
    const values: Record<DataKeyword, number | string> = {
      ANGLE_1: 1.5, ANGLE_2: 2.5, CARRIER_POWER: -120.25, CLOCK_BIAS: '1.0', CLOCK_DRIFT: '2.0', DOPPLER_COUNT: '7',
      DOPPLER_INSTANTANEOUS: 1.25, DOPPLER_INTEGRATED: '1.5', DOR: '-2.0', MAG: '4.5', PC_N0: 44.5, PR_N0: '40.0', PRESSURE: '1013.0',
      RANGE: 1234.5, RCS: '2.0', RECEIVE_FREQ_1: 1.5, RECEIVE_FREQ_2: 2.5, RECEIVE_FREQ_3: 3.5, RECEIVE_FREQ_4: 4.5,
      RECEIVE_FREQ_5: 5.5, RECEIVE_FREQ: 6.5, RECEIVE_PHASE_CT_1: '1.5', RECEIVE_PHASE_CT_2: '2', RECEIVE_PHASE_CT_3: '3',
      RECEIVE_PHASE_CT_4: '4', RECEIVE_PHASE_CT_5: '5', RHUMIDITY: '50.0', STEC: '3.0', TEMPERATURE: '293.0',
      TRANSMIT_FREQ_1: 1, TRANSMIT_FREQ_2: 2, TRANSMIT_FREQ_3: 3, TRANSMIT_FREQ_4: 4, TRANSMIT_FREQ_5: 5,
      TRANSMIT_FREQ_RATE_1: '0.1', TRANSMIT_FREQ_RATE_2: '0.2', TRANSMIT_FREQ_RATE_3: '0.3', TRANSMIT_FREQ_RATE_4: '0.4',
      TRANSMIT_FREQ_RATE_5: '0.5', TRANSMIT_PHASE_CT_1: '1', TRANSMIT_PHASE_CT_2: '2', TRANSMIT_PHASE_CT_3: '3',
      TRANSMIT_PHASE_CT_4: '4', TRANSMIT_PHASE_CT_5: '5', TROPO_DRY: '2.0', TROPO_WET: '0.1', VLBI_DELAY: '-1.0',
    };
    const observations = (Object.entries(values) as [DataKeyword, number | string][]).map(([k, v]) => obs(k, v));
    // MODE rules out PATH_1 and PATH_2 or PATH, so one segment goes with each mode.
    const { PATH_1, PATH_2, ...sequential } = all;
    const { PATH, ...rest } = all;
    const difference: Metadata = { ...rest, MODE: 'SINGLE_DIFF' };
    const reversed = (m: Metadata) => Object.fromEntries(Object.entries(m).reverse()) as Metadata;
    const m: TdmMessage = {
      version: '2.0', comments: [], creationDate: t, originator: 'EXAMPLE',
      segments: [sequential, difference].map((metadata) => ({ comments: [], metadata: reversed(metadata), dataComments: [], utc: true, observations })),
    };
    const text = writeTdm(m);
    expect(readTdm(text)).toEqual(m);
    const written = text.split('META_START\n').slice(1).map((s) => s.split('META_STOP')[0]!.trim().split('\n').map((l) => l.split(' = ')[0]));
    expect(written).toEqual([Object.keys(sequential), Object.keys(difference)]);
  });

  it('writes version 2.0 only', () => {
    const one = { ...message(), version: '1.0' as const };
    expect(writeTdm(one)).toMatch(/^CCSDS_TDM_VERS = 2\.0\n/);
    const read = readTdm(writeTdm(one).replace('= 2.0', '= 1.0'));
    expect(read.version).toBe('1.0');
    expect(writeTdm(read)).toMatch(/^CCSDS_TDM_VERS = 2\.0\n/);
    for (const m of [message([obs('MAG', '4.5')]), message([obs('RECEIVE_PHASE_CT_1', '1')]), message(undefined, { ...meta, DOPPLER_COUNT_SCALE: '1' })]) {
      expect(codeOf(() => writeTdm({ ...m, version: '1.0' }))).toBe('value');
      expect(codeOf(() => writeTdm(m))).toBe('accepted');
    }
  });

  it('keeps a phase of any number of digits', () => {
    const phase = '-12345678901234567890.123456789012345678';
    for (const keyword of ['RECEIVE_PHASE_CT_1', 'TRANSMIT_PHASE_CT_1'] as const) {
      expect(readTdm(writeTdm(message([obs(keyword, phase)]))).segments[0]!.observations[0]!.value).toBe(phase);
      for (const bad of ['1e5', '1.', '.5', '1,5', 'NaN']) expect([bad, codeOf(() => writeTdm(message([obs(keyword, bad)])))]).toEqual([bad, 'value']);
    }
  });

  it('round trips several segments', () => {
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

  it('keeps digits past a microsecond inside the second', () => {
    for (const time of ['2030-12-31T23:59:60.9999999', '2030-12-31T23:59:59.9999999']) {
      const read = readTdm(writeTdm(message()).replace(/ANGLE_1 = \S+/, `ANGLE_1 = ${time}`));
      const again = writeTdm(read);
      expect(again).toContain(`${time.slice(0, -1)} 1.0000`);
      expect(readTdm(again)).toEqual(read);
    }
  });

  it('states the units of the number keywords', () => {
    expect(readFileSync(new URL('../src/types.ts', import.meta.url), 'utf8')).toContain('dBW, not dBm');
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
