import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TdmError, readTdm, writeTdm } from '../src';

// A checkout may change line ends, so they are made the same here.
const vector = (name: string) => readFileSync(new URL(`../vectors/${name}.tdm`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const pass = vector('one-way-pass');
const t = Date.UTC(2031, 2, 5, 9, 41);

function errorOf(text: string, options = {}): [string, number | undefined] {
  try { readTdm(text, options); } catch (e) { if (e instanceof TdmError) return [e.code, e.line]; throw e; }
  return ['accepted', undefined];
}

describe('readTdm', () => {
  it('reads the one-way pass and writes it back the same', () => {
    const m = readTdm(pass);
    const s = m.segments[0]!;
    expect(m).toMatchObject({ version: '2.0', originator: 'EXAMPLE', messageId: 'pass-7' });
    expect(s.utc).toBe(true);
    expect(s.observations).toHaveLength(11);
    expect(s.observations[0]).toEqual({ time: t, keyword: 'TRANSMIT_FREQ_1', value: 2.2e9 });
    expect(s.observations[3]!.value).toBe(2200041250.125);
    expect(writeTdm(m)).toBe(pass);
  });

  it('reads day of year, loose blanks, floating point and another time system', () => {
    const [a, b] = readTdm(vector('other-forms')).segments;
    expect(a!.observations).toEqual([
      { time: t, keyword: 'RANGE', value: 1500 }, { time: t + 500, keyword: 'DOPPLER_INSTANTANEOUS', value: -3.25 },
      { time: t + 1000, keyword: 'RANGE', value: 1493.000000001 }, { time: t + 1000, keyword: 'PR_N0', value: '40.0' },
    ]);
    expect(a!.metadata.PARTICIPANT_1).toBe('STATION A');
    expect(b!.utc).toBe(false);
    expect(b!.comments).toEqual(['another time system is kept but not interpreted']);
    expect(b!.observations[0]!.value).toBe('1.23456789012345e-06');
    expect(b!.observations[0]!.time).toBeCloseTo(t + 123.456, 2);
    const again = writeTdm(readTdm(vector('other-forms')));
    expect(again).toContain('CLOCK_BIAS = 2031-03-05T09:41:00.123456 1.23456789012345e-06');
    expect(writeTdm(readTdm(again))).toBe(again);
  });

  it('takes every line end', () => {
    for (const end of ['\r\n', '\r', '\n\r']) expect(readTdm(pass.replaceAll('\n', end))).toEqual(readTdm(pass));
    expect(readTdm(pass.trimEnd())).toEqual(readTdm(pass));
    expect(errorOf(pass.replaceAll('\n', '\r\n').replace('PATH = 1,2', 'PATH = 9'))).toEqual(['value', 15]);
  });

  it('reads a bare COMMENT as an empty comment', () => {
    const m = readTdm(pass.replace('DATA_START\n', 'DATA_START\nCOMMENT\n').replace('META_START\n', 'META_START\n  COMMENT\n'));
    expect(m.segments[0]!.comments![0]).toBe('');
    expect(m.segments[0]!.dataComments![0]).toBe('');
    expect(readTdm(writeTdm(m))).toEqual(m);
  });

  it('takes indexed metadata in any order among themselves', () => {
    const swapped = pass.replace('PARTICIPANT_1 = EXAMPLESAT\nPARTICIPANT_2 = STATION-A', 'PARTICIPANT_2 = STATION-A\nPARTICIPANT_1 = EXAMPLESAT');
    expect(swapped).not.toBe(pass);
    expect(writeTdm(readTdm(swapped))).toBe(pass);
    for (const stem of ['EPHEMERIS_NAME', 'TRANSMIT_DELAY', 'RECEIVE_DELAY', 'PATH']) {
      // Each row goes where table 3-3 has it: paths for MODE and PATH, names after them, delays at the end.
      const lines = `${stem}_2 = 1\n${stem}_1 = 1\n`;
      const [from, to] = stem === 'PATH' ? ['MODE = SEQUENTIAL\nPATH = 1,2\n', lines]
        : stem === 'EPHEMERIS_NAME' ? ['INTEGRATION_INTERVAL', `${lines}INTEGRATION_INTERVAL`] : ['META_STOP', `${lines}META_STOP`];
      const placed = pass.replace(from!, to!);
      expect([stem, errorOf(placed)[0]]).toEqual([stem, 'accepted']);
    }
    expect(errorOf(pass.replace('PARTICIPANT_2 = STATION-A', 'PARTICIPANT_1 = STATION-A'))[0]).toBe('order');
  });

  it('refuses a frequency sum that is not finite', () => {
    const text = pass.replace('FREQ_OFFSET = 2200000000.0', 'FREQ_OFFSET = 1.7e308').replace(' 41250.125', ' 1.7e308');
    expect(errorOf(text)[0]).toBe('value');
  });

  it('refuses a CREATION_DATE in second 60', () => {
    expect(errorOf(pass.replace('2031-03-05T10:00:00.000', '2030-12-31T23:59:60'))).toEqual(['time', 3]);
  });

  it('refuses bad input with the line number', () => {
    const lineOf = (part: string) => pass.slice(0, pass.indexOf(part)).split('\n').length;
    const change = (from: string, to: string) => pass.replace(from, to);
    const cases: [string, string, string, number][] = [
      ['unknown version', change('VERS = 2.0', 'VERS = 3.0'), 'value', 1],
      ['header order', change('CREATION_DATE = 2031-03-05T10:00:00.000\n', ''), 'structure', 3],
      ['tab', change('MODE = ', 'MODE\t= '), 'line', lineOf('MODE =')],
      ['long line', change('COMMENT one station', `COMMENT ${'x'.repeat(250)}`), 'line', lineOf('COMMENT one station')],
      ['lower case keyword', change('MODE =', 'mode ='), 'syntax', lineOf('MODE =')],
      ['no value', change('MODE = SEQUENTIAL', 'MODE ='), 'syntax', lineOf('MODE =')],
      ['unknown metadata keyword', change('MODE =', 'SPEED ='), 'keyword', lineOf('MODE =')],
      ['metadata order', change('MODE = SEQUENTIAL\nPATH = 1,2', 'PATH = 1,2\nMODE = SEQUENTIAL'), 'order', lineOf('PATH =')],
      ['metadata comment late', change('PATH = 1,2\n', 'PATH = 1,2\nCOMMENT late\n'), 'structure', lineOf('INTEGRATION_INTERVAL')],
      ['missing TIME_SYSTEM', change('TIME_SYSTEM = UTC\n', ''), 'metadata', lineOf('META_STOP') - 1],
      ['no META_STOP', change('META_STOP\n', ''), 'structure', lineOf('META_STOP') + 1],
      ['no DATA_START', change('DATA_START\n', ''), 'structure', lineOf('DATA_START')],
      ['no DATA_STOP', change('DATA_STOP\n', ''), 'structure', pass.split('\n').length - 1],
      ['data comment late', change('DATA_STOP', 'COMMENT late\nDATA_STOP'), 'structure', lineOf('DATA_STOP')],
      ['unknown data keyword', change('PC_N0 = ', 'PC_NO = '), 'keyword', lineOf('PC_N0 =')],
      ['no measurement', change(' 52.75', ''), 'syntax', lineOf('PC_N0 =')],
      ['bad number', change(' 52.75', ' 52.'), 'value', lineOf('PC_N0 =')],
      ['NaN', change(' 52.75', ' NaN'), 'value', lineOf('PC_N0 =')],
      ['exponent without a point', change(' 52.75', ' 5e1'), 'value', lineOf('PC_N0 =')],
      ['17 digits', change(' 52.75', ' 52.750000000000000'), 'value', lineOf('PC_N0 =')],
      ['angle range', change(' 123.4567', ' 360.0000'), 'value', lineOf('ANGLE_1 =')],
      ['time out of order', change('09:41:01.000 123.9000', '09:40:59.000 123.9000'), 'order', lineOf('123.9000')],
      ['time repeated', change('09:41:01.000 123.9000', '09:41:00 123.9000'), 'order', lineOf('123.9000')],
      ['February 30', change('CREATION_DATE = 2031-03-05', 'CREATION_DATE = 2031-02-30'), 'time', 3],
      ['day 366 of a common year', change('CREATION_DATE = 2031-03-05', 'CREATION_DATE = 2031-366'), 'time', 3],
      ['leap second mid day', change('09:41:01.000 123.9000', '09:41:60 123.9000'), 'time', lineOf('123.9000')],
      ['trailing text', `${pass}ORIGINATOR = AGAIN\n`, 'structure', pass.split('\n').length],
    ];
    for (const [name, text, code, line] of cases) expect([name, ...errorOf(text)]).toEqual([name, code, line]);
  });

  it('allows a leap second only in UTC', () => {
    const text = pass.replace('2031-03-05T09:41:01.000 123.9000', '2031-12-31T23:59:60 123.9000');
    expect(readTdm(text).segments[0]!.observations[6]!.leapSecond).toBe(true);
    expect(errorOf(text.replace('= UTC', '= GPS'))[0]).toBe('time');
  });

  it('bounds the input and needs a data record', () => {
    expect(errorOf(pass, { maxBytes: 100 })).toEqual(['size', undefined]);
    expect(errorOf('')[0]).toBe('structure');
    expect(errorOf(pass.replace(/DATA_START[^]*DATA_STOP/, 'DATA_START\nDATA_STOP'))[0]).toBe('structure');
    expect(errorOf(pass.slice(0, pass.indexOf('META_START')))[0]).toBe('structure');
  });
});
