/**
 * The rules that give the contracts in `types.ts` one meaning: validation, reservation geometry on a master grid, level
 * lookup, the continuity verdict and the grading-conditions verdict. Pure functions, no DSP (Experimental tier).
 */
import type {
  CalibrationProfile,
  ChannelConditions,
  ConditionsVerdict,
  ContentAsset,
  ContentPosition,
  ContentSource,
  ContinuityReport,
  ContinuityVerdict,
  EnvironmentKind,
  Hz,
  LevelReference,
  LossObservability,
  MasterGrid,
  MeasuredConditions,
  Propagation,
  Reservation,
  ReservationState,
  ResolvedReservations,
  RfEnvironment,
  SessionRecord,
  SuppressedRegion,
  TransmitterActivity,
  VirtualTransmitter,
} from './types.js';

/** Defaults and limits of the reservation contract. */
export const RESERVATION = {
  /** Default minimum suppression of received content in the core, dB. */
  defaultSuppressionDb: 60,
  /** The core must be at least this many transition widths wide, so there is a core at all. */
  minCoreTransitions: 1,
  /** A reservation is switched on or off over this long, seconds, so there is no click and no restart. */
  switchRampS: 0.01,
} as const;

/**
 * What "received content outside a reservation is preserved" means, measured on the content just outside the edge:
 * its power changes by no more than `maxPowerChangeDb`, and the error added to it is at least `minErrorRejectionDb`
 * below it.
 */
export const ADJACENT_PRESERVATION = { maxPowerChangeDb: 0.05, minErrorRejectionDb: 60 } as const;

export interface Issue {
  readonly level: 'error' | 'warning';
  readonly path: string;
  readonly message: string;
}

const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const edges = (r: Reservation): [Hz, Hz] => [r.centerFrequencyHz - r.bandwidthHz / 2, r.centerFrequencyHz + r.bandwidthHz / 2];

/** Checks an environment document. Errors make it unusable; warnings are shown to the author. */
export function validateRfEnvironment(env: RfEnvironment): Issue[] {
  const out: Issue[] = [];
  const err = (path: string, message: string): void => {
    out.push({ level: 'error', path, message });
  };
  const warn = (path: string, message: string): void => {
    out.push({ level: 'warning', path, message });
  };
  if (env.schema !== 'rftk-rf-environment/1') err('schema', `unknown schema "${String(env.schema)}"`);
  if (!Number.isInteger(env.timeline?.seed)) err('timeline.seed', 'a seed is required (an integer)');
  const ids = new Set<string>();
  const unique = (path: string, id: string): void => {
    if (!id) err(path, 'id is empty');
    else if (ids.has(id)) err(path, `id "${id}" is used twice`);
    ids.add(id);
  };
  for (const [i, s] of env.physicalSources.entries()) unique(`physicalSources[${i}].id`, s.id);
  for (const [i, s] of env.recordedSources.entries()) unique(`recordedSources[${i}].id`, s.id);
  const masters =
    env.physicalSources.filter((s) => s.enabled).length + env.recordedSources.filter((s) => s.enabled && s.role === 'master').length;
  if (masters > 1) err('physicalSources', 'more than one enabled master source: exactly one source defines the sample grid');
  if (masters === 0 && !env.composition.simulatedFrontEnd) {
    err('composition.simulatedFrontEnd', 'no master source: a simulated front end is required to define level and noise');
  }
  const assets = new Map(env.assets.map((a) => [a.id, a]));
  const hashes = new Map<string, string>();
  env.assets.forEach((a, i) => {
    unique(`assets[${i}].id`, a.id);
    if (!/^[0-9a-f]{64}$/u.test(a.sha256)) err(`assets[${i}].sha256`, 'a SHA-256 of the content is required (64 hex characters)');
    const twin = hashes.get(a.sha256);
    if (twin) warn(`assets[${i}]`, `same content as asset "${twin}"; reference that one instead of storing it twice`);
    hashes.set(a.sha256, a.id);
  });
  const transmitters = new Map(env.transmitters.map((e) => [e.id, e]));
  env.transmitters.forEach((e, i) => {
    const p = `transmitters[${i}]`;
    unique(`${p}.id`, e.id);
    if (!finite(e.centerFrequencyHz) || e.centerFrequencyHz <= 0) err(`${p}.centerFrequencyHz`, 'must be an absolute frequency above 0 Hz');
    if (!finite(e.occupiedBandwidthHz) || e.occupiedBandwidthHz <= 0) err(`${p}.occupiedBandwidthHz`, 'must be above 0 Hz');
    if (!finite(receivedPowerDbm(e.propagation))) err(`${p}.propagation`, 'must give a received power (dBm at the antenna port)');
    for (const id of contentAssetIds(e.content)) {
      const a = assets.get(id);
      if (!a) err(`${p}.content`, `content asset "${id}" does not exist`);
      else if (
        a.kind === 'audio' &&
        !(finite(a.durationS) && a.durationS > 0) &&
        (e.content.type === 'playlist' || (e.content.type === 'asset' && e.content.loop))
      ) {
        err(`${p}.content`, `audio asset "${id}" needs durationS, so the position in the broadcast can be found without decoding`);
      }
    }
    if (e.schedule && !(e.schedule.stopS > e.schedule.startS)) err(`${p}.schedule`, 'stopS must be after startS');
  });
  const claimed = new Map<string, string>();
  env.reservations.forEach((r, i) => {
    const p = `reservations[${i}]`;
    unique(`${p}.id`, r.id);
    if (!finite(r.centerFrequencyHz) || r.centerFrequencyHz <= 0) err(`${p}.centerFrequencyHz`, 'must be an absolute frequency above 0 Hz');
    if (!finite(r.transitionHz) || r.transitionHz <= 0) err(`${p}.transitionHz`, 'must be above 0 Hz');
    if (!finite(r.bandwidthHz) || r.bandwidthHz < (2 + RESERVATION.minCoreTransitions) * r.transitionHz) {
      err(`${p}.bandwidthHz`, `must be at least ${2 + RESERVATION.minCoreTransitions} transition widths, so a core remains`);
    }
    if (!finite(r.suppressionDb) || r.suppressionDb <= 0) err(`${p}.suppressionDb`, 'must be above 0 dB');
    const [lo, hi] = edges(r);
    for (const id of r.transmitterIds) {
      const e = transmitters.get(id);
      if (!e) {
        err(`${p}.transmitterIds`, `transmitter "${id}" does not exist`);
        continue;
      }
      const other = claimed.get(id);
      if (other) err(`${p}.transmitterIds`, `transmitter "${id}" already belongs to reservation "${other}"`);
      claimed.set(id, r.id);
      const eLo = e.centerFrequencyHz - e.occupiedBandwidthHz / 2;
      const eHi = e.centerFrequencyHz + e.occupiedBandwidthHz / 2;
      if (eLo < lo + r.transitionHz || eHi > hi - r.transitionHz) {
        err(`${p}.transmitterIds`, `transmitter "${id}" does not fit inside the core (reservation less its two transition bands)`);
      }
    }
    if (r.mode === 'replacement' && r.transmitterIds.length > 1)
      warn(`${p}.mode`, 'a replacement holds one channel; use "reserved" for several transmitters');
  });
  env.reservations.forEach((a, i) => {
    env.reservations.slice(i + 1).forEach((b) => {
      const [aLo, aHi] = edges(a);
      const [bLo, bHi] = edges(b);
      if (aLo < bHi && bLo < aHi) {
        const msg = `reservations "${a.id}" and "${b.id}" overlap`;
        if (env.composition.overlap === 'reject') err(`reservations[${i}]`, msg);
        else warn(`reservations[${i}]`, `${msg}; they are merged into one suppressed region`);
      }
    });
  });
  // An transmitter outside every reservation that sits inside one's band would be removed with the live content if it were
  // added first; the engine adds transmitters after suppression, so this is allowed, but it is rarely intended.
  env.transmitters.forEach((e, i) => {
    if (claimed.has(e.id)) return;
    const hit = env.reservations.find((r) => Math.abs(e.centerFrequencyHz - r.centerFrequencyHz) < r.bandwidthHz / 2);
    if (hit) warn(`transmitters[${i}]`, `transmitter "${e.id}" lies inside reservation "${hit.id}" but is not listed in it`);
  });
  return out;
}

/**
 * Places the enabled reservations on a master grid.
 *
 * - Reservations are fixed in absolute frequency; only their state changes when the grid moves.
 * - Reservations that overlap or touch are merged into one region, so no content is suppressed twice and there is no
 *   transition band between them. The region takes the deepest suppression of its members and the noise rule of the
 *   member with the highest priority (ties: first in the list).
 * - A region is clipped to the usable band. A clipped edge has no transition; that is safe because nothing outside the
 *   usable band is displayed or demodulated.
 */
export function resolveReservations(reservations: readonly Reservation[], grid: MasterGrid): ResolvedReservations {
  const half = (grid.sampleRateHz * grid.usableFraction) / 2;
  const bandLo = grid.centerFrequencyHz - half;
  const bandHi = grid.centerFrequencyHz + half;
  const states: Record<string, ReservationState> = {};
  const live: Reservation[] = [];
  for (const r of reservations) {
    const [lo, hi] = edges(r);
    if (!r.enabled || hi <= bandLo || lo >= bandHi) {
      states[r.id] = 'inactive';
      continue;
    }
    const coreIn = lo + r.transitionHz >= bandLo && hi - r.transitionHz <= bandHi;
    states[r.id] = lo >= bandLo && hi <= bandHi ? 'active' : coreIn ? 'partial' : 'out-of-band';
    live.push(r);
  }
  const order = new Map(reservations.map((r, i) => [r.id, i]));
  const sorted = [...live].sort((a, b) => edges(a)[0] - edges(b)[0]);
  const groups: Reservation[][] = [];
  let end = Number.NEGATIVE_INFINITY;
  for (const r of sorted) {
    const [lo, hi] = edges(r);
    if (groups.length > 0 && lo <= end) (groups[groups.length - 1] as Reservation[]).push(r);
    else groups.push([r]);
    end = Math.max(end, hi);
  }
  const regions: SuppressedRegion[] = groups.map((g) => {
    const first = g[0] as Reservation;
    const last = g.reduce((a, b) => (edges(b)[1] > edges(a)[1] ? b : a));
    const lo = edges(first)[0];
    const hi = edges(last)[1];
    const top = [...g].sort(
      (a, b) => (b.priority ?? 0) - (a.priority ?? 0) || (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0),
    )[0] as Reservation;
    const cutLo = lo < bandLo;
    const cutHi = hi > bandHi;
    const tLo = cutLo ? 0 : first.transitionHz;
    const tHi = cutHi ? 0 : last.transitionHz;
    const loHz = Math.max(lo, bandLo);
    const hiHz = Math.min(hi, bandHi);
    return {
      loHz,
      hiHz,
      coreLoHz: Math.min(hiHz, Math.max(loHz, lo + first.transitionHz)),
      coreHiHz: Math.max(loHz, Math.min(hiHz, hi - last.transitionHz)),
      transitionLoHz: tLo,
      transitionHiHz: tHi,
      suppressionDb: Math.max(...g.map((r) => r.suppressionDb)),
      reservationIds: g.map((r) => r.id).sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0)),
      noise: top.noise,
    };
  });
  return { regions, states };
}

/** How an environment is composed. Recorded masters make a hybrid reproducible, so they are their own kind. */
export function classifyEnvironment(env: RfEnvironment): EnvironmentKind {
  const physical = env.physicalSources.some((s) => s.enabled);
  const recorded = env.recordedSources.some((s) => s.enabled);
  const synthetic = env.transmitters.some((e) => e.enabled);
  if (!physical && !recorded) return 'simulated';
  if (!synthetic) return 'live-only';
  if (!physical) return 'recorded-hybrid';
  const reserved = new Set(env.reservations.filter((r) => r.enabled).flatMap((r) => r.transmitterIds));
  const additive = env.transmitters.some((e) => e.enabled && e.purpose === 'station' && !reserved.has(e.id));
  return additive ? 'hybrid-additive' : 'hybrid-replacement';
}

/** Default grading approach for each kind of environment. A scenario may be stricter, never looser. */
export const DEFAULT_GRADING: Readonly<
  Record<EnvironmentKind, 'analytical' | 'controlled-with-validation' | 'adaptive-or-ungraded' | 'recorded-conditions' | 'ungraded'>
> = {
  simulated: 'analytical',
  'hybrid-replacement': 'controlled-with-validation',
  'hybrid-additive': 'adaptive-or-ungraded',
  'recorded-hybrid': 'recorded-conditions',
  'live-only': 'ungraded',
};

/**
 * Full-scale power at one frequency and gain configuration.
 *
 * A point with exactly the same gains is used directly (linear interpolation in frequency between the two nearest such
 * points, the nearest one outside their range). Otherwise the nearest point is moved to the requested gains with
 * `gainSlopes`, and the result is at best 'nominal'. Without a profile, or without a usable point, the state is 'unknown'.
 */
export function levelReference(
  profile: CalibrationProfile | null,
  frequencyHz: Hz,
  gains: Readonly<Record<string, number>>,
): LevelReference {
  const none: LevelReference = { state: 'unknown', fullScaleDbm: null, uncertaintyDb: null };
  if (!profile || profile.points.length === 0) return none;
  const names = Object.keys(gains);
  const same = profile.points.filter((p) => Object.keys(p.gains).length === names.length && names.every((n) => p.gains[n] === gains[n]));
  if (same.length > 0) {
    const pts = [...same].sort((a, b) => a.frequencyHz - b.frequencyHz);
    const first = pts[0] as (typeof pts)[number];
    const last = pts[pts.length - 1] as (typeof pts)[number];
    const hi = pts.findIndex((p) => p.frequencyHz >= frequencyHz);
    // Below the first point, above the last point, or between two
    const a = hi < 0 ? last : hi === 0 ? first : (pts[hi - 1] as (typeof pts)[number]);
    const b = hi < 0 ? last : (pts[hi] as (typeof pts)[number]);
    const t = a === b ? 0 : (frequencyHz - a.frequencyHz) / (b.frequencyHz - a.frequencyHz);
    const fullScaleDbm = a.fullScaleDbm + t * (b.fullScaleDbm - a.fullScaleDbm);
    const u = Math.max(a.uncertaintyDb ?? Number.NaN, b.uncertaintyDb ?? Number.NaN);
    const calibrated = profile.state === 'calibrated' && Number.isFinite(u);
    return { state: calibrated ? 'calibrated' : 'nominal', fullScaleDbm, uncertaintyDb: Number.isFinite(u) ? u : null };
  }
  if (!profile.gainSlopes) return none;
  const slopes = profile.gainSlopes;
  let best: { d: number; value: number } | null = null;
  for (const p of profile.points) {
    let value = p.fullScaleDbm;
    let ok = true;
    for (const n of names) {
      const slope = slopes[n];
      const from = p.gains[n];
      if (slope === undefined || from === undefined) ok = false;
      else value += slope * ((gains[n] as number) - from);
    }
    const d = Math.abs(p.frequencyHz - frequencyHz);
    if (ok && (!best || d < best.d)) best = { d, value };
  }
  return best ? { state: 'nominal', fullScaleDbm: best.value, uncertaintyDb: null } : none;
}

/** Zero detected is not zero proven: the verdict says which one a report supports. */
export function continuityVerdict(r: ContinuityReport, _observable: LossObservability): ContinuityVerdict {
  const count = (v: number): boolean => Number.isInteger(v) && v >= 0;
  let applicationLost: bigint | null = null;
  try {
    applicationLost = BigInt(r.applicationLostSamples);
  } catch {
    applicationLost = null;
  }
  const events = r.deviceOverrunEvents;
  const longest = r.deviceLongestOverrunBytes;
  const diff = r.deviceSentMinusHostBytes;
  const invalid =
    applicationLost === null ||
    applicationLost < 0n ||
    ![r.ringDroppedFrames, r.dspOverruns, r.transportFailures, r.transportShortTransfers, r.unknownLossEvents].every(count) ||
    (events !== null && !count(events)) ||
    (longest !== null && !count(longest)) ||
    (diff !== null && !Number.isInteger(diff));
  // Only a valid count can show a loss; a reading that is not a whole number shows only that the instrument is broken.
  const seen = (v: number | null): boolean => v !== null && Number.isInteger(v) && v > 0;
  const lost =
    (applicationLost ?? 0n) > 0n ||
    [r.ringDroppedFrames, r.dspOverruns, r.transportFailures, r.transportShortTransfers, r.unknownLossEvents, events, diff].some(seen);
  // A loss that was seen is reported even when another reading is nonsense.
  if (lost) return 'loss';
  // The host cannot hold bytes the device never sent; an overrun cannot have a size without an event.
  const contradictory = (diff ?? 0) < 0 || (events === 0 && (longest ?? 0) > 0) || (events === null && longest !== null);
  if (invalid || contradictory) return 'inconsistent';
  // Proof needs the readings themselves, both exactly zero. What a source declares observable proves nothing.
  return events === 0 && diff === 0 ? 'no-loss-proven' : 'no-loss-detected';
}

/**
 * Compares what was measured in a reservation with what the scenario needs. A condition that could not be measured makes
 * the verdict 'unverifiable', never 'met': a student is not graded on conditions nobody checked.
 */
export function judgeConditions(need: ChannelConditions | undefined, got: MeasuredConditions): ConditionsVerdict {
  const reasons: string[] = [];
  let unverifiable = false;
  if (got.state !== 'active' && got.state !== 'partial') {
    return {
      state: 'not-met',
      reasons: [
        `the reserved channel is ${got.state === 'inactive' ? 'not in the received band' : 'only partly inside the received band'}`,
      ],
    };
  }
  if (!need) return { state: 'met', reasons };
  if (need.maxResidualDbc !== undefined) {
    if (got.residualDbc === null) unverifiable = true;
    else if (got.residualDbc > need.maxResidualDbc) {
      reasons.push(
        `the original signal is still ${got.residualDbc.toFixed(1)} dB relative to the exercise signal (limit ${need.maxResidualDbc} dB)`,
      );
    }
  }
  if (need.snrDb) {
    if (got.snrDb === null) unverifiable = true;
    else if (Math.abs(got.snrDb - need.snrDb.target) > need.snrDb.toleranceDb) {
      reasons.push(
        `signal-to-noise ratio is ${got.snrDb.toFixed(1)} dB (the exercise needs ${need.snrDb.target} dB within ${need.snrDb.toleranceDb} dB)`,
      );
    }
  }
  if (need.maxClippedFraction !== undefined) {
    if (got.clippedFraction === null) unverifiable = true;
    else if (got.clippedFraction > need.maxClippedFraction) reasons.push('the receiver is overloaded by a strong signal');
  }
  if (reasons.length > 0) return { state: 'not-met', reasons };
  return unverifiable
    ? { state: 'unverifiable', reasons: ['a required channel condition could not be measured'] }
    : { state: 'met', reasons };
}

/** Limits on what a synthetic station may hold in memory or on disk. */
export const RENDERING = {
  /** Decoded audio kept ahead of the modulator, seconds at most. */
  maxDecodedAudioSeconds: 2,
  /** Generated IQ kept at once, in blocks of the master grid, at most. */
  maxIqBlocks: 4,
  /** Generated IQ is written to storage only when the operator asks for a recording. */
  persistGeneratedIq: false,
} as const;

/** Assets a content source refers to. */
export function contentAssetIds(c: ContentSource): string[] {
  if (c.type === 'asset' || c.type === 'messages') return [c.assetId];
  if (c.type === 'playlist') return c.items.map((i) => i.assetId);
  return [];
}

/** Mean power at the receiver's antenna port, dBm, before fading. */
export function receivedPowerDbm(p: Propagation): number {
  return p.type === 'received' ? p.powerDbm : p.eirpDbm - p.pathLossDb + (p.receiveGainDb ?? 0);
}

/** Seconds since the transmitter last came on the air, or null when it is off the air at `sceneTimeS`. */
export function onAirSeconds(tx: VirtualTransmitter, sceneTimeS: number): number | null {
  const s = tx.schedule;
  if (!s) return sceneTimeS;
  let t = sceneTimeS - s.startS;
  if (t < 0) return null;
  if (s.periodS !== undefined && s.periodS > 0) t %= s.periodS;
  return t < s.stopS - s.startS ? t : null;
}

/**
 * Lazy activation. A transmitter costs something only while it is on the air AND its emission overlaps the sampled band.
 * Outside the band it is dormant: nothing is decoded or generated, and its place in its content is recomputed from scene
 * time when it comes back into the band (`contentPosition`).
 */
export function transmitterActivity(tx: VirtualTransmitter, grid: MasterGrid, sceneTimeS: number): TransmitterActivity {
  if (!tx.enabled) return 'disabled';
  if (onAirSeconds(tx, sceneTimeS) === null) return 'off-air';
  const half = (grid.sampleRateHz * grid.usableFraction) / 2;
  const inBand =
    tx.centerFrequencyHz + tx.occupiedBandwidthHz / 2 > grid.centerFrequencyHz - half &&
    tx.centerFrequencyHz - tx.occupiedBandwidthHz / 2 < grid.centerFrequencyHz + half;
  return inBand ? 'rendering' : 'dormant';
}

/**
 * Where a transmitter is in its content at `sceneTimeS`, from scene time alone (no decoding, no state carried while
 * dormant). Null when it is off the air, or when finite content has run out.
 */
export function contentPosition(tx: VirtualTransmitter, assets: readonly ContentAsset[], sceneTimeS: number): ContentPosition | null {
  const t = onAirSeconds(tx, sceneTimeS);
  if (t === null) return null;
  const c = tx.content;
  const duration = (id: string): number => assets.find((a) => a.id === id)?.durationS ?? Number.NaN;
  if (c.type === 'asset') {
    const d = duration(c.assetId);
    const at = t + (c.startOffsetS ?? 0);
    if (!(d > 0)) return c.loop ? null : { assetId: c.assetId, offsetS: at, item: 0 };
    if (!c.loop) return at < d ? { assetId: c.assetId, offsetS: at, item: 0 } : null;
    return { assetId: c.assetId, offsetS: at % d, item: 0 };
  }
  if (c.type === 'playlist') {
    const spans = c.items.map((i) => ({ play: duration(i.assetId), gap: i.gapS ?? 0 }));
    const total = spans.reduce((a, s) => a + s.play + s.gap, 0);
    if (!(total > 0)) return null;
    if (!c.loop && t >= total) return null;
    let at = t % total;
    for (let i = 0; i < spans.length; i++) {
      const s = spans[i] as (typeof spans)[number];
      if (at < s.play) return { assetId: (c.items[i] as (typeof c.items)[number]).assetId, offsetS: at, item: i };
      at -= s.play;
      if (at < s.gap) return { assetId: null, offsetS: at, item: i };
      at -= s.gap;
    }
    return null;
  }
  return { assetId: null, offsetS: t, item: 0 };
}

/** Checks that a session record is what its kind says: a compact session holds no IQ and involves no hardware. */
export function validateSessionRecord(r: SessionRecord): Issue[] {
  const out: Issue[] = [];
  const hardware = r.environment.physicalSources.some((s) => s.enabled) || r.environment.recordedSources.some((s) => s.enabled);
  if (r.kind === 'compact-simulated' && (hardware || r.hardwareRecordings.length > 0)) {
    out.push({ level: 'error', path: 'kind', message: 'a compact session cannot involve a receiver or recorded IQ; use "hardware-iq"' });
  }
  if (r.kind === 'hardware-iq' && r.environment.physicalSources.some((s) => s.enabled) && r.hardwareRecordings.length === 0) {
    out.push({
      level: 'error',
      path: 'hardwareRecordings',
      message: 'a session with a receiver can only be replayed from its recorded hardware IQ',
    });
  }
  const used = new Set(r.environment.assets.map((a) => a.sha256));
  for (const a of r.assets)
    if (!used.has(a.sha256)) out.push({ level: 'warning', path: 'assets', message: `asset "${a.id}" is not used by the scene` });
  for (const a of r.environment.assets) {
    if (!r.assets.some((x) => x.sha256 === a.sha256))
      out.push({ level: 'error', path: 'assets', message: `asset "${a.id}" is used by the scene but not listed by hash` });
  }
  return out;
}
