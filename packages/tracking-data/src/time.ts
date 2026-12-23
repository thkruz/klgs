// Time tags of 4.3.9: calendar (CCSDS 301 code A) or day of year (code B), with an optional Z.
import { fail } from './errors';

export interface TimeTag {
  ms: number;
  leapSecond: boolean;
  /** Sorts as text in time order, second 60 included. */
  key: string;
}

const FORM = /^(\d{4})-(?:(\d\d)-(\d\d)|(\d{3}))T(\d\d):(\d\d):(\d\d)(?:\.(\d+))?Z?$/;

/** A leap second is the last second of a month. */
const endsMonth = (ms: number) => new Date(ms).getUTCDate() === 1;

export function parseTime(text: string, leapAllowed: boolean, line?: number): TimeTag {
  const m = FORM.exec(text) ?? fail('time', `"${text}" is not a time tag`, line);
  const [, y, month, day, doy, hh, mm, ss, fraction = ''] = m;
  const h = Number(hh), min = Number(mm), s = Number(ss);
  const date = new Date(0);
  date.setUTCFullYear(Number(y), doy ? 0 : Number(month) - 1, doy ? Number(doy) : Number(day));
  const real = date.getUTCFullYear() === Number(y) && (doy ? Number(doy) > 0 : date.getUTCMonth() === Number(month) - 1 && date.getUTCDate() === Number(day));
  if (!real || h > 23 || min > 59 || s > 60) fail('time', `"${text}" is not a real time`, line);
  const whole = date.getTime() + (h * 3600 + min * 60 + s) * 1000;
  const leapSecond = s === 60;
  if (leapSecond && !(leapAllowed && h === 23 && min === 59 && endsMonth(whole))) fail('time', `"${text}": no leap second can be there`, line);
  const millis = Number(fraction.slice(0, 3).padEnd(3, '0')) + (fraction.length > 3 ? Number(`0.${fraction.slice(3)}`) : 0);
  const key = `${date.toISOString().slice(0, 10)}T${hh}:${mm}:${ss}${fraction.replace(/0+$/, '')}`;
  // Digits past a microsecond must not round the time into the next second, which a second 60 cannot be written from.
  return { ms: whole + Math.min(millis, 999.999), leapSecond, key };
}

/** Calendar form with milliseconds, or microseconds when `ms` has a fraction. */
export function formatTime(ms: number, leapSecond = false): string {
  if (!Number.isFinite(ms)) fail('time', `${ms} is not a time`);
  let whole = Math.floor(ms);
  let micros = Math.round((ms - whole) * 1000);
  if (micros === 1000) { whole++; micros = 0; }
  const date = new Date(leapSecond ? whole - 1000 : whole);
  if (!(date.getUTCFullYear() >= 0 && date.getUTCFullYear() <= 9999)) fail('time', `${ms} is outside the years 0000 to 9999`);
  let text = date.toISOString().slice(0, -1);
  if (leapSecond) {
    if (!(text.slice(11, 19) === '23:59:59' && endsMonth(whole))) fail('time', `${text}: no leap second can follow`);
    text = `${text.slice(0, 17)}60${text.slice(19)}`;
  }
  return micros ? text + String(micros).padStart(3, '0') : text;
}
