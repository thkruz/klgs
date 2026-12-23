// CCSDS time code formats, 301.0-B-4 section 3 and annex A.
// Every value states its own precision. No leap second table is applied anywhere here.
import { concat } from './bytes';
import { fail, int } from './errors';

/** 1 is the CCSDS epoch 1958-01-01, 2 an agency epoch (P-field code identification and bit 4). */
export type EpochLevel = 1 | 2;

/**
 * CCSDS unsegmented time code (3.2): a count of seconds and a binary fraction.
 * Level 1 counts TAI seconds, so leap seconds never enter it.
 */
export interface Cuc {
  level: EpochLevel;
  seconds: bigint;
  /** 1 to 7. */
  coarseOctets: number;
  /** Numerator over 256^fineOctets; the precision is 256^-fineOctets seconds. */
  fraction: bigint;
  /** 0 to 10. */
  fineOctets: number;
  /** Two mission-defined bits of the second P-field octet. */
  mission?: number;
}

/**
 * CCSDS day segmented time code (3.3). It is based on UTC: the milliseconds of a day with a positive
 * leap second run to 86,400,999 (annex A). The caller knows which days those are.
 */
export interface Cds {
  level: EpochLevel;
  day: number;
  dayOctets: 2 | 3;
  msOfDay: number;
  /** 'ms' has no submillisecond segment. */
  resolution: 'ms' | 'us' | 'ps';
  /** Microseconds or picoseconds of the millisecond, by `resolution`. 0 for 'ms'. */
  subMs: number;
}

export type CalendarDate = { year: number; month: number; day: number } | { year: number; dayOfYear: number };

/**
 * Calendar segmented (3.4) and ASCII (3.5) codes. UTC based: second 60 is a positive leap second.
 * `fraction` holds the decimal digits after the second, so its length is the precision.
 */
export type CalendarTime = CalendarDate & { hour: number; minute: number; second: number; fraction: string };

function uintBytes(v: bigint, octets: number, what: string): Uint8Array {
  if (v < 0n || v >> BigInt(8 * octets) !== 0n) fail('field', `${what} does not fit in ${octets} octets`);
  const out = new Uint8Array(octets);
  for (let i = octets - 1; i >= 0; i--, v >>= 8n) out[i] = Number(v & 0xffn);
  return out;
}

function uintValue(b: Uint8Array): bigint {
  let v = 0n;
  for (const x of b) v = (v << 8n) | BigInt(x);
  return v;
}

export interface CucFormat {
  level: EpochLevel;
  coarseOctets: number;
  fineOctets: number;
  mission?: number;
}

export function encodeCucPField(f: CucFormat): Uint8Array {
  int(f.coarseOctets, 'basic time octets', 7, 1);
  int(f.fineOctets, 'fraction octets', 10);
  int(f.mission ?? 0, 'mission bits', 3);
  int(f.level, 'level', 2, 1);
  const coarse = Math.min(f.coarseOctets, 4);
  const fine = Math.min(f.fineOctets, 3);
  const moreCoarse = f.coarseOctets - coarse;
  const moreFine = f.fineOctets - fine;
  const extended = moreCoarse > 0 || moreFine > 0 || !!f.mission;
  const first = (extended ? 0x80 : 0) | ((f.level === 1 ? 1 : 2) << 4) | ((coarse - 1) << 2) | fine;
  return extended ? Uint8Array.of(first, (moreCoarse << 5) | (moreFine << 2) | (f.mission ?? 0)) : Uint8Array.of(first);
}

function readCucPField(b: Uint8Array): CucFormat & { length: number } {
  if (!b.length) fail('truncated', 'no P-field');
  const id = (b[0]! >> 4) & 7;
  if (id !== 1 && id !== 2) fail('field', `time code identification ${id} is not CUC`);
  const f = { level: id as EpochLevel, coarseOctets: ((b[0]! >> 2) & 3) + 1, fineOctets: b[0]! & 3, length: 1, mission: 0 };
  if (b[0]! & 0x80) {
    if (b.length < 2) fail('truncated', 'P-field extension octet missing');
    // A third P-field octet has no defined meaning.
    if (b[1]! & 0x80) fail('field', 'P-field extends past two octets');
    f.coarseOctets += (b[1]! >> 5) & 3;
    f.fineOctets += (b[1]! >> 2) & 7;
    f.mission = b[1]! & 3;
    f.length = 2;
  }
  return f;
}

/** `pField: false` gives the T-field alone, for a format fixed by management. */
export function encodeCuc(t: Cuc, options: { pField?: boolean } = {}): Uint8Array {
  const p = encodeCucPField(t);
  return concat([
    options.pField === false ? new Uint8Array(0) : p,
    uintBytes(t.seconds, t.coarseOctets, 'seconds'),
    uintBytes(t.fraction, t.fineOctets, 'fraction'),
  ]);
}

/** Without `implicit` the bytes start with the P-field. */
export function decodeCuc(b: Uint8Array, implicit?: CucFormat): Cuc {
  const f = implicit ? { ...implicit, length: 0 } : readCucPField(b);
  if (implicit) encodeCucPField(implicit);
  const want = f.length + f.coarseOctets + f.fineOctets;
  if (b.length !== want) fail(b.length < want ? 'truncated' : 'length', `CUC of ${want} octets, got ${b.length}`);
  const mid = f.length + f.coarseOctets;
  return {
    level: f.level, coarseOctets: f.coarseOctets, fineOctets: f.fineOctets, mission: f.mission ?? 0,
    seconds: uintValue(b.subarray(f.length, mid)), fraction: uintValue(b.subarray(mid)),
  };
}

const SUB = { ms: { code: 0, octets: 0, max: 0 }, us: { code: 1, octets: 2, max: 999 }, ps: { code: 2, octets: 4, max: 999_999_999 } } as const;
const MS_OF_DAY_MAX = 86_400_999;

export type CdsFormat = Pick<Cds, 'level' | 'dayOctets' | 'resolution'>;

export function encodeCds(t: Cds, options: { pField?: boolean } = {}): Uint8Array {
  int(t.level, 'level', 2, 1);
  int(t.dayOctets, 'day segment octets', 3, 2);
  const sub = SUB[t.resolution];
  if (!sub) fail('field', 'resolution');
  int(t.day, 'day', 2 ** (8 * t.dayOctets) - 1);
  int(t.msOfDay, 'millisecond of day', MS_OF_DAY_MAX);
  int(t.subMs, 'submillisecond', sub.max);
  const p = 0x40 | (t.level === 2 ? 0x08 : 0) | (t.dayOctets === 3 ? 0x04 : 0) | sub.code;
  return concat([
    options.pField === false ? new Uint8Array(0) : Uint8Array.of(p),
    uintBytes(BigInt(t.day), t.dayOctets, 'day'),
    uintBytes(BigInt(t.msOfDay), 4, 'millisecond'),
    uintBytes(BigInt(t.subMs), sub.octets, 'submillisecond'),
  ]);
}

function readCdsPField(b: Uint8Array): CdsFormat {
  if (!b.length) fail('truncated', 'no P-field');
  const p = b[0]!;
  if (p & 0x80) fail('field', 'CDS has no P-field extension');
  if (((p >> 4) & 7) !== 4) fail('field', 'time code identification is not CDS');
  const resolution = (['ms', 'us', 'ps'] as const)[p & 3];
  if (!resolution) fail('field', 'reserved submillisecond length');
  return { level: p & 0x08 ? 2 : 1, dayOctets: p & 0x04 ? 3 : 2, resolution };
}

export function decodeCds(b: Uint8Array, implicit?: CdsFormat): Cds {
  const f = implicit ?? readCdsPField(b);
  const at = implicit ? 0 : 1;
  const want = at + f.dayOctets + 4 + SUB[f.resolution].octets;
  if (b.length !== want) fail(b.length < want ? 'truncated' : 'length', `CDS of ${want} octets, got ${b.length}`);
  const t: Cds = {
    level: f.level, dayOctets: f.dayOctets, resolution: f.resolution,
    day: Number(uintValue(b.subarray(at, at + f.dayOctets))),
    msOfDay: Number(uintValue(b.subarray(at + f.dayOctets, at + f.dayOctets + 4))),
    subMs: Number(uintValue(b.subarray(at + f.dayOctets + 4))),
  };
  if (t.msOfDay > MS_OF_DAY_MAX || t.subMs > SUB[f.resolution].max) fail('time', 'time segment out of range (annex A)');
  return t;
}

const isLeap = (y: number) => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
const monthDays = (y: number, m: number) => [31, isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]!;

/** Ranges of annex A. */
function checkCalendar(t: CalendarTime): void {
  const range = (v: number, lo: number, hi: number, what: string) => {
    if (!Number.isInteger(v) || v < lo || v > hi) fail('time', `${what} ${v}`);
  };
  range(t.year, 1, 9999, 'year');
  if ('dayOfYear' in t) range(t.dayOfYear, 1, isLeap(t.year) ? 366 : 365, 'day of year');
  else {
    range(t.month, 1, 12, 'month');
    range(t.day, 1, monthDays(t.year, t.month), 'day of month');
  }
  range(t.hour, 0, 23, 'hour');
  range(t.minute, 0, 59, 'minute');
  range(t.second, 0, 60, 'second');
  if (!/^[0-9]*$/.test(t.fraction)) fail('time', 'fraction is not decimal digits');
}

const bcd = (v: number) => (Math.floor(v / 10) << 4) | (v % 10);
function unbcd(b: number): number {
  if (b >> 4 > 9 || (b & 15) > 9) fail('time', 'not a decimal digit pair');
  return (b >> 4) * 10 + (b & 15);
}

/** Calendar segmented code. The fraction has an even number of digits, 0 to 12. */
export function encodeCcs(t: CalendarTime, options: { pField?: boolean } = {}): Uint8Array {
  checkCalendar(t);
  if (t.fraction.length % 2 || t.fraction.length > 12) fail('time', 'CCS fraction has 0, 2, 4, ... 12 digits');
  const byDay = 'dayOfYear' in t;
  const out = options.pField === false ? [] : [0x50 | (byDay ? 0x08 : 0) | (t.fraction.length / 2)];
  out.push(bcd(Math.floor(t.year / 100)), bcd(t.year % 100));
  // Day of year is 16 bits with the four most significant bits zero (3.4.1.2).
  if (byDay) out.push(bcd(Math.floor(t.dayOfYear / 100)), bcd(t.dayOfYear % 100));
  else out.push(bcd(t.month), bcd(t.day));
  out.push(bcd(t.hour), bcd(t.minute), bcd(t.second));
  for (let i = 0; i < t.fraction.length; i += 2) out.push(bcd(Number(t.fraction.slice(i, i + 2))));
  return Uint8Array.from(out);
}

export interface CcsFormat { dayOfYear: boolean; fractionOctets: number }

export function decodeCcs(b: Uint8Array, implicit?: CcsFormat): CalendarTime {
  let format = implicit;
  if (!format) {
    if (!b.length) fail('truncated', 'no P-field');
    if (b[0]! & 0x80 || ((b[0]! >> 4) & 7) !== 5) fail('field', 'P-field is not CCS');
    format = { dayOfYear: !!(b[0]! & 0x08), fractionOctets: b[0]! & 7 };
  }
  if (format.fractionOctets > 6) fail('field', 'unused CCS resolution code');
  const at = implicit ? 0 : 1;
  const want = at + 7 + format.fractionOctets;
  if (b.length !== want) fail(b.length < want ? 'truncated' : 'length', `CCS of ${want} octets, got ${b.length}`);
  const v = Array.from(b.subarray(at), unbcd);
  const year = v[0]! * 100 + v[1]!;
  const date: CalendarDate = format.dayOfYear ? { year, dayOfYear: v[2]! * 100 + v[3]! } : { year, month: v[2]!, day: v[3]! };
  const t = { ...date, hour: v[4]!, minute: v[5]!, second: v[6]!, fraction: v.slice(7).map((x) => String(x).padStart(2, '0')).join('') };
  checkCalendar(t);
  return t;
}

const pad = (v: number, n: number) => String(v).padStart(n, '0');

/** ASCII time code A (month and day) or B (day of year), by the date given. Text of one octet per character. */
export function encodeAsciiTime(t: CalendarTime, options: { z?: boolean } = {}): string {
  checkCalendar(t);
  const date = 'dayOfYear' in t ? `${pad(t.year, 4)}-${pad(t.dayOfYear, 3)}` : `${pad(t.year, 4)}-${pad(t.month, 2)}-${pad(t.day, 2)}`;
  return `${date}T${pad(t.hour, 2)}:${pad(t.minute, 2)}:${pad(t.second, 2)}${t.fraction && `.${t.fraction}`}${options.z === false ? '' : 'Z'}`;
}

/** Complete codes only; the calendar and time subsets of 3.5.1.3 are refused. */
export function decodeAsciiTime(text: string): CalendarTime {
  const m = /^(\d{4})-(?:(\d{2})-(\d{2})|(\d{3}))T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z?$/.exec(text);
  if (!m) fail('time', `not an ASCII time code: ${JSON.stringify(text.slice(0, 40))}`);
  const year = Number(m[1]);
  const date: CalendarDate = m[4] ? { year, dayOfYear: Number(m[4]) } : { year, month: Number(m[2]), day: Number(m[3]) };
  const t = { ...date, hour: Number(m[5]), minute: Number(m[6]), second: Number(m[7]), fraction: m[8] ?? '' };
  checkCalendar(t);
  return t;
}
