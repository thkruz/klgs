import { OrbitModel, SUN_CODE, DEFAULT_STATION } from './orbit';
import type { Station, SunState } from './orbit';
import { KLSAT_TLE } from './tle';

export type EventKind = 'AOS' | 'LOS' | 'ECLIPSE_ENTER' | 'ECLIPSE_EXIT' | 'PENUMBRA_ENTER' | 'PENUMBRA_EXIT' | 'CAPTURE';
export interface ScheduleEvent { tS: number; kind: EventKind }
export interface PowerConfig {
  capacityWh: number; loadW: { SAFE: number; NOMINAL: number }; generationSunlitW: number; initialSocPct: number;
}
/** The wire message of PROTOCOL.md. */
export interface Schedule {
  type: 'schedule';
  missionId: string;
  linkMode: 'MISSION' | 'ENGINEERING';
  tle: [string, string];
  startUtcMs: number;
  rate: number;
  validForS: number;
  initial: { contact: boolean; sun: 0 | 1 | 2 };
  events: ScheduleEvent[];
  power: PowerConfig;
  /** Only the time changes: a craft that models its hardware keeps its charge, heat and pointing. */
  keepState?: boolean;
  /** Simulated ground track, sample i at mission time i * stepS: [latDeg, lonDeg, altKm, speedKmS]. */
  track?: GroundTrack;
}
export interface GroundTrack { stepS: number; samples: [number, number, number, number][] }
export interface ScheduleMeta {
  generator: 'ootk-live' | 'timer-fixture';
  label: string;
  station: Station;
  windowSimS: number;
  realDurationS: number;
  startIso: string;
  passes: { aosS: number; losS: number; maxElDeg: number }[];
  /**
   * Every site, the first one first; absent with one site. `station` and `passes` above stay those of the first site. The
   * AOS and LOS events of the schedule are the contacts of all sites together.
   */
  sites?: (FurtherStation & { passes: ScheduleMeta['passes'] })[];
  eclipses: { enterS: number | null; exitS: number | null }[];
  captureTS: number;
  notes: string[];
  /** only for endurance schedules */
  endurance?: { hours: number; passCount: number; contactS: number; contactFraction: number; packetBytes: number; trackStepS: number; trackSamples: number; trackMaxErrorKm: number };
}

/**
 * The craft's position for the whole schedule window, from the same ootk model and start time as the pass and eclipse
 * events. Mission time t is startUtcMs + t * 1000 (the schedule rate only changes how fast the flight clock runs).
 * Rounded to keep the upload small (about 20 KB for 90 minutes at 10 s).
 */
export function buildTrack(model: OrbitModel, startUtcMs: number, validForS: number, stepS = 10): GroundTrack {
  const r = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;
  const samples: GroundTrack['samples'] = [];
  for (let t = 0; t <= validForS + stepS; t += stepS) {
    const p = model.position(startUtcMs + t * 1000);
    samples.push([r(p.latDeg, 4), r(p.lonDeg, 4), r(p.altKm, 1), r(p.speedKmS, 3)]);
  }
  return { stepS, samples };
}

export const DEFAULT_POWER: PowerConfig = {
  capacityWh: 8.7, loadW: { SAFE: 0.8, NOMINAL: 1.6 }, generationSunlitW: 2.4, initialSocPct: 80,
};

/** The id of the first site where the caller gives none. */
export const FIRST_SITE_ID = 'primary';

export interface FurtherStation { id: string; station: Station }

interface SiteOptions {
  /** id of the first site, only used with further stations; default FIRST_SITE_ID */
  stationId?: string;
  /** more sites that follow the same spacecraft */
  furtherStations?: FurtherStation[];
}

/** Overlapping or touching contacts become one, so that AOS and LOS events alternate. */
export function mergeContacts(passes: readonly ScheduleMeta['passes'][number][]): { aosS: number; losS: number }[] {
  const out: { aosS: number; losS: number }[] = [];
  for (const { aosS, losS } of [...passes].sort((a, b) => a.aosS - b.aosS)) {
    const last = out.at(-1);
    if (last && aosS <= last.losS) last.losS = Math.max(last.losS, losS);
    else out.push({ aosS, losS });
  }
  return out;
}

/** The passes of one site that start inside the schedule window, in seconds from its start. */
function windowPasses(model: OrbitModel, startMs: number, windowS: number): ScheduleMeta['passes'] {
  const t = (ms: number) => Math.round((ms - startMs) / 1000);
  // Scan an hour past the end so a pass in progress at the end still gets its LOS.
  return findPasses(model, startMs, startMs + (windowS + 3600) * 1000)
    .map((p) => ({ aosS: t(p.aosMs), losS: t(p.losMs), maxElDeg: Math.round(p.maxElDeg * 10) / 10 }))
    .filter((p) => p.aosS < windowS);
}

function furtherSites(opts: SiteOptions, tle: [string, string], startMs: number, windowS: number): NonNullable<ScheduleMeta['sites']> {
  const further = opts.furtherStations ?? [];
  const ids = [opts.stationId ?? FIRST_SITE_ID, ...further.map((f) => f.id)];
  if (new Set(ids).size !== ids.length) throw new Error('two sites have the same id');
  return further.map(({ id, station }) => ({ id, station, passes: windowPasses(new OrbitModel(tle, station), startMs, windowS) }));
}

interface Passes { aosMs: number; losMs: number; maxElDeg: number }

/** Bisect a boolean transition to whole seconds. `a` has f(a)=from, `b` has f(b)=!from. Returns first ms where state differs. */
function refine<T>(f: (ms: number) => T, a: number, b: number): number {
  const va = f(a);
  let lo = a; let hi = b;
  while (hi - lo > 1000) {
    const mid = lo + Math.floor((hi - lo) / 2000) * 1000;
    if (mid === lo) break;
    if (f(mid) === va) lo = mid; else hi = mid;
  }
  return hi;
}

/** The highest moment between two times with one highest point between them, as a whole second. */
function peak(elDeg: (ms: number) => number, a: number, b: number): number {
  while (b - a > 1000) {
    const third = (b - a) / 3, x = Math.round(a + third), y = Math.round(b - third);
    if (elDeg(x) < elDeg(y)) a = x; else b = y;
  }
  return Math.round((a + b) / 2000) * 1000;
}

/** Contact passes found by scanning [fromMs, toMs]; transitions refined to 1 s. A pass that begins and ends between two samples counts too. */
export function findPasses(model: OrbitModel, fromMs: number, toMs: number, stepS = 20): Passes[] {
  const out: Passes[] = [];
  const contact = (ms: number) => model.look(ms).contact;
  let prev = contact(fromMs);
  let cur: Partial<Passes> | null = prev ? { aosMs: fromMs, maxElDeg: model.look(fromMs).elDeg } : null;
  // The last two samples. The one before the start only says whether the craft was rising.
  let before = { ms: fromMs - stepS * 1000, look: model.look(fromMs - stepS * 1000) }, last = { ms: fromMs, look: model.look(fromMs) };
  for (let ms = fromMs + stepS * 1000; ms <= toMs; ms += stepS * 1000) {
    const l = model.look(ms);
    if (cur) cur.maxElDeg = Math.max(cur.maxElDeg ?? -90, l.elDeg);
    if (l.contact !== prev) {
      const t = refine(contact, ms - stepS * 1000, ms);
      if (l.contact) cur = { aosMs: t, maxElDeg: l.elDeg };
      else if (cur) { out.push({ aosMs: cur.aosMs!, losMs: t, maxElDeg: cur.maxElDeg ?? 0 }); cur = null; }
      prev = l.contact;
    } else if (!l.contact && last.look.elDeg >= before.look.elDeg && last.look.elDeg >= l.elDeg) {
      const from = Math.max(fromMs, before.ms), top = peak((x) => model.look(x).elDeg, from, ms);
      if (!before.look.contact && !last.look.contact && contact(top)) out.push({ aosMs: refine(contact, from, top), losMs: refine(contact, top, ms), maxElDeg: model.look(top).elDeg });
    }
    before = last; last = { ms, look: l };
  }
  return out;
}

/** Sun-state events in [startMs, endMs], each refined to 1 s. */
export function sunEvents(model: OrbitModel, startMs: number, endMs: number, stepS = 10): { tMs: number; kind: EventKind }[] {
  const ev: { tMs: number; kind: EventKind }[] = [];
  let prev: SunState = model.sun(startMs);
  for (let ms = startMs + stepS * 1000; ms <= endMs + stepS * 1000; ms += stepS * 1000) {
    const s = model.sun(Math.min(ms, endMs));
    if (s !== prev) {
      const t = refine((x) => model.sun(x), ms - stepS * 1000, Math.min(ms, endMs));
      if (prev === 'penumbra' && s === 'umbra') { ev.push({ tMs: t, kind: 'PENUMBRA_EXIT' }, { tMs: t, kind: 'ECLIPSE_ENTER' }); }
      else if (s === 'umbra') ev.push({ tMs: t, kind: 'ECLIPSE_ENTER' });
      else if (prev === 'umbra' && s === 'penumbra') ev.push({ tMs: t, kind: 'ECLIPSE_EXIT' }, { tMs: t, kind: 'PENUMBRA_ENTER' });
      else if (prev === 'umbra') ev.push({ tMs: t, kind: 'ECLIPSE_EXIT' });
      else if (s === 'penumbra') ev.push({ tMs: t, kind: 'PENUMBRA_ENTER' });
      else ev.push({ tMs: t, kind: 'PENUMBRA_EXIT' });
      prev = s;
    }
    if (ms >= endMs) break;
  }
  return ev;
}

export interface DemoOptions extends SiteOptions {
  missionId: string;
  tle?: [string, string];
  station?: Station;
  /** earliest start of the search */
  fromMs?: number;
  searchHours?: number;
  linkMode?: 'MISSION' | 'ENGINEERING';
  /** override the computed rate (simulated seconds per real second) */
  rate?: number;
  targetRealMinutes?: number;
  power?: PowerConfig;
  /** seconds of contact kept before the first LOS and after the second AOS */
  leadInS?: number;
  tailS?: number;
}

export interface DemoResult { schedule: Schedule; meta: ScheduleMeta }

/**
 * Finds a demo window: contact, then loss of signal, then reacquisition of the next pass, with an umbra
 * interval inside the window. Passes over one station are about 90 minutes apart, so the window is about
 * 90 simulated minutes and the rate is chosen so it lasts about 8 real minutes.
 */
export function buildDemoSchedule(opts: DemoOptions): DemoResult {
  const tle = opts.tle ?? KLSAT_TLE;
  const station = opts.station ?? DEFAULT_STATION;
  const model = new OrbitModel(tle, station);
  const from = opts.fromMs ?? Date.UTC(2026, 11, 19, 0, 0, 0);
  const to = from + (opts.searchHours ?? 24) * 3600_000;
  const lead = opts.leadInS ?? 120;
  const tail = opts.tailS ?? 180;
  const passes = findPasses(model, from, to).filter((p) => p.maxElDeg >= station.maskDeg + 2);
  type Cand = { a: Passes; b: Passes; startMs: number; endMs: number; ev: ReturnType<typeof sunEvents> };
  let best: Cand | null = null;
  for (let i = 0; i + 1 < passes.length; i++) {
    const a = passes[i]; const b = passes[i + 1];
    if (a.losMs - a.aosMs < (lead + 60) * 1000 || b.losMs - b.aosMs < (tail + 30) * 1000) continue;
    const startMs = a.losMs - lead * 1000;
    const endMs = b.aosMs + tail * 1000;
    const ev = sunEvents(model, startMs, endMs);
    const hasEclipse = ev.some((e) => e.kind === 'ECLIPSE_ENTER') || model.sun(startMs) === 'umbra';
    if (!hasEclipse) continue;
    if (!best || endMs - startMs < best.endMs - best.startMs) best = { a, b, startMs, endMs, ev };
  }
  if (!best) throw new Error('no demo window with contact, loss of signal, reacquisition and eclipse found');
  const { a, b, startMs, endMs, ev } = best;
  const windowS = Math.round((endMs - startMs) / 1000);
  const rate = opts.rate ?? Math.max(1, Math.round(windowS / ((opts.targetRealMinutes ?? 8) * 60)));
  const t = (ms: number) => Math.round((ms - startMs) / 1000);
  const ownPasses = [a, b].map((p) => ({ aosS: t(p.aosMs), losS: t(p.losMs), maxElDeg: Math.round(p.maxElDeg * 10) / 10 }));
  const further = furtherSites(opts, tle, startMs, windowS);
  const events: ScheduleEvent[] = ev.map((e) => ({ tS: t(e.tMs), kind: e.kind }));
  if (!further.length) events.unshift({ tS: t(a.losMs), kind: 'LOS' }, { tS: t(b.aosMs), kind: 'AOS' });
  else {
    for (const c of mergeContacts([...windowPasses(model, startMs, windowS), ...further.flatMap((f) => f.passes)])) {
      if (c.aosS > 0) events.push({ tS: c.aosS, kind: 'AOS' });
      if (c.losS < windowS) events.push({ tS: c.losS, kind: 'LOS' });
    }
  }
  const captureTS = Math.round((t(a.losMs) + t(b.aosMs)) / 2);
  events.push({ tS: captureTS, kind: 'CAPTURE' });
  events.sort((x, y) => x.tS - y.tS);
  const initialSun = model.sun(startMs);
  const schedule: Schedule = {
    type: 'schedule', missionId: opts.missionId, linkMode: opts.linkMode ?? 'MISSION', tle, startUtcMs: startMs, rate,
    validForS: windowS + 600,
    initial: { contact: model.look(startMs).contact || further.some((f) => f.passes.some((p) => p.aosS <= 0)), sun: SUN_CODE[initialSun] },
    events, power: opts.power ?? DEFAULT_POWER,
  };
  schedule.track = buildTrack(model, startMs, schedule.validForS);
  const eclipses: ScheduleMeta['eclipses'] = [];
  const insideUmbraAtStart = initialSun === 'umbra';
  let open: number | null = insideUmbraAtStart ? 0 : null;
  for (const e of events) {
    if (e.kind === 'ECLIPSE_ENTER') open = e.tS;
    if (e.kind === 'ECLIPSE_EXIT') { eclipses.push({ enterS: open, exitS: e.tS }); open = null; }
  }
  if (open !== null) eclipses.push({ enterS: open, exitS: null });
  const meta: ScheduleMeta = {
    generator: 'ootk-live', label: 'KLSAT-1 demo: pass, loss of signal with eclipse and capture, reacquisition on the next pass',
    station, windowSimS: windowS, realDurationS: Math.round(windowS / rate), startIso: new Date(startMs).toISOString(),
    passes: ownPasses, ...(further.length && { sites: [{ id: opts.stationId ?? FIRST_SITE_ID, station, passes: ownPasses }, ...further] }),
    eclipses, captureTS,
    notes: [
      'Consecutive passes over one station are about 90 minutes apart; the second pass is the genuine next pass.',
      `rate ${rate} simulated s per real s makes the ${windowS} s window last about ${Math.round(windowS / rate)} real s.`,
      'Penumbra counts as sunlit. Sun state = umbra while ECLIPSE_ENTER is open, else penumbra while PENUMBRA_ENTER is open, else sunlit.',
    ],
  };
  return { schedule, meta };
}

/** Clearly labeled test fixture: contact and sun on fixed timers, no orbit. Never use as a mission schedule. */
export function timerFixtureSchedule(missionId: string, startUtcMs: number): DemoResult {
  const schedule: Schedule = {
    type: 'schedule', missionId, linkMode: 'MISSION', tle: KLSAT_TLE, startUtcMs, rate: 30, validForS: 3300,
    initial: { contact: true, sun: 2 },
    events: [{ tS: 750, kind: 'LOS' }, { tS: 1050, kind: 'ECLIPSE_ENTER' }, { tS: 1350, kind: 'CAPTURE' },
      { tS: 1650, kind: 'ECLIPSE_EXIT' }, { tS: 1950, kind: 'AOS' }],
    power: DEFAULT_POWER,
  };
  schedule.track = buildTrack(new OrbitModel(KLSAT_TLE), startUtcMs, schedule.validForS);
  const meta: ScheduleMeta = {
    generator: 'timer-fixture', label: 'TEST FIXTURE ONLY: scripted timers, not computed from the TLE', station: DEFAULT_STATION,
    windowSimS: 3300, realDurationS: 110, startIso: new Date(startUtcMs).toISOString(), passes: [], eclipses: [{ enterS: 1050, exitS: 1650 }],
    captureTS: 1350, notes: ['Scripted timer schedule for tests only.'],
  };
  return { schedule, meta };
}

export interface EnduranceOptions extends SiteOptions {
  missionId: string;
  /** schedule start (UTC ms), whole seconds; default is now */
  startMs?: number;
  hours?: number;
  tle?: [string, string];
  station?: Station;
  linkMode?: 'MISSION' | 'ENGINEERING';
  power?: PowerConfig;
  /** simulated seconds per real second; default 1 */
  rate?: number;
  /** what this schedule is for; default: an endurance test */
  label?: string;
  /** the whole serialized schedule must stay under this many bytes */
  maxBytes?: number;
}

export const SCHEDULE_MAX_BYTES = 65536;

function haversineKm(a: [number, number], b: [number, number]): number {
  const rad = Math.PI / 180;
  const dLat = (b[0] - a[0]) * rad; const dLon = (b[1] - a[1]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** The flight side's interpolation (linear, longitude the short way round), reproduced to measure the thinning error. */
function interpLatLon(a: number[], b: number[], f: number): [number, number] {
  let dLon = b[1] - a[1];
  if (dLon > 180) dLon -= 360; else if (dLon < -180) dLon += 360;
  return [a[0] + (b[0] - a[0]) * f, a[1] + dLon * f];
}

/**
 * A schedule of `hours` mission hours starting exactly at `startMs`, in real time unless `rate` says otherwise: the genuine
 * passes over the station at its mask elevation, umbra and penumbra events, and the simulated ground track, as the demo schedule has but unaccelerated. No CAPTURE
 * events (an endurance test should not add scheduled load). The track is thinned until the whole message fits `maxBytes`
 * (a 40 h track at 10 s would be about 570 KB); the interpolation error this causes is measured at every interval midpoint
 * and returned in `meta.endurance`.
 */
export function buildEnduranceSchedule(opts: EnduranceOptions): DemoResult {
  const tle = opts.tle ?? KLSAT_TLE;
  const station = opts.station ?? DEFAULT_STATION;
  const hours = opts.hours ?? 40;
  if (!(hours > 0 && hours <= 72)) throw new Error('hours must be between 0 and 72');
  const rate = opts.rate ?? 1;
  if (!(rate >= 1 && rate <= 1000)) throw new Error('rate must be between 1 and 1000');
  const maxBytes = opts.maxBytes ?? SCHEDULE_MAX_BYTES;
  const model = new OrbitModel(tle, station);
  const startMs = Math.floor((opts.startMs ?? Date.now()) / 1000) * 1000;
  const windowS = Math.round(hours * 3600);
  const endMs = startMs + windowS * 1000;
  const t = (ms: number) => Math.round((ms - startMs) / 1000);
  // Scan an hour past the end so a pass in progress at the end still gets its AOS; events after the window are dropped.
  const passes = findPasses(model, startMs, endMs + 3600_000);
  const events: ScheduleEvent[] = [];
  const metaPasses: ScheduleMeta['passes'] = [];
  let contactS = 0;
  for (const p of passes) {
    const aos = t(p.aosMs);
    if (aos < windowS) metaPasses.push({ aosS: aos, losS: t(p.losMs), maxElDeg: Math.round(p.maxElDeg * 10) / 10 });
  }
  const further = furtherSites(opts, tle, startMs, windowS);
  const contacts = further.length ? mergeContacts([...metaPasses, ...further.flatMap((f) => f.passes)]) : metaPasses;
  for (const { aosS, losS } of contacts) {
    if (aosS > 0) events.push({ tS: aosS, kind: 'AOS' });
    if (losS < windowS) events.push({ tS: losS, kind: 'LOS' });
    contactS += Math.min(losS, windowS) - Math.max(aosS, 0);
  }
  const initialSun = model.sun(startMs);
  for (const e of sunEvents(model, startMs, endMs)) events.push({ tS: t(e.tMs), kind: e.kind });
  events.sort((x, y) => x.tS - y.tS);
  const validForS = windowS + 600;
  const schedule: Schedule = {
    type: 'schedule', missionId: opts.missionId, linkMode: opts.linkMode ?? 'MISSION', tle, startUtcMs: startMs, rate,
    validForS,
    initial: { contact: model.look(startMs).contact || further.some((f) => f.passes.some((p) => p.aosS <= 0)), sun: SUN_CODE[initialSun] },
    events, power: opts.power ?? DEFAULT_POWER,
  };
  const bytes = (s: Schedule) => new TextEncoder().encode(JSON.stringify(s)).length;
  const rd = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;
  const makeTrack = (stepS: number): GroundTrack => {
    const samples: GroundTrack['samples'] = [];
    for (let s = 0; s <= validForS + stepS; s += stepS) {
      const p = model.position(startMs + s * 1000);
      samples.push([rd(p.latDeg, 2), rd(p.lonDeg, 2), Math.round(p.altKm), rd(p.speedKmS, 2)]);
    }
    return { stepS, samples };
  };
  let stepS = 10;
  let track = makeTrack(stepS);
  for (;;) {
    schedule.track = track;
    if (bytes(schedule) <= maxBytes) break;
    stepS = Math.ceil(stepS * 1.1 / 5) * 5;
    if (stepS > 600) throw new Error(`schedule cannot fit ${maxBytes} bytes even with a ${stepS} s track step`);
    track = makeTrack(stepS);
  }
  // Interpolation error at the midpoint of every interval, against the model at that instant.
  let maxErrKm = 0;
  for (let i = 0; i + 1 < track.samples.length; i++) {
    const mid = (i + 0.5) * stepS;
    if (mid > validForS) break;
    const p = model.position(startMs + mid * 1000);
    maxErrKm = Math.max(maxErrKm, haversineKm(interpLatLon(track.samples[i], track.samples[i + 1], 0.5), [p.latDeg, p.lonDeg]));
  }
  const packetBytes = bytes(schedule);
  const eclipses: ScheduleMeta['eclipses'] = [];
  let open: number | null = initialSun === 'umbra' ? 0 : null;
  for (const e of events) {
    if (e.kind === 'ECLIPSE_ENTER') open = e.tS;
    if (e.kind === 'ECLIPSE_EXIT') { eclipses.push({ enterS: open, exitS: e.tS }); open = null; }
  }
  if (open !== null) eclipses.push({ enterS: open, exitS: null });
  const meta: ScheduleMeta = {
    generator: 'ootk-live', label: opts.label ?? `KLSAT-1 endurance: ${hours} h ${rate === 1 ? 'real time (rate 1)' : `at rate ${rate}`}, genuine passes, eclipses and ground track`,
    station, windowSimS: windowS, realDurationS: Math.round(windowS / rate), startIso: new Date(startMs).toISOString(),
    passes: metaPasses, ...(further.length && { sites: [{ id: opts.stationId ?? FIRST_SITE_ID, station, passes: metaPasses }, ...further] }),
    eclipses, captureTS: -1,
    notes: [
      `rate ${rate}: ${windowS} s of mission time last ${Math.round(windowS / rate)} real seconds; the schedule stays valid ${validForS - windowS} s longer.`,
      `Track thinned to one sample every ${stepS} s to fit the ${maxBytes} byte limit; worst interpolation error ${maxErrKm.toFixed(1)} km.`,
      'Penumbra counts as sunlit. No CAPTURE events are scheduled.',
    ],
    endurance: { hours, passCount: metaPasses.length, contactS, contactFraction: Math.round((contactS / windowS) * 10000) / 10000, packetBytes, trackStepS: stepS, trackSamples: track.samples.length, trackMaxErrorKm: Math.round(maxErrKm * 10) / 10 },
  };
  return { schedule, meta };
}
