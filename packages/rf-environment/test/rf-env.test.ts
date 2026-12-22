import { describe, expect, it } from 'vitest';
import {
  type CalibrationProfile,
  type ContentAsset,
  type ContinuityReport,
  classifyEnvironment,
  contentPosition,
  continuityVerdict,
  DEFAULT_GRADING,
  judgeConditions,
  levelReference,
  RENDERING,
  type Reservation,
  type RfEnvironment,
  receivedPowerDbm,
  resolveReservations,
  type SessionRecord,
  transmitterActivity,
  type VirtualTransmitter,
  validateRfEnvironment,
  validateSessionRecord,
} from '../src/index.js';

const station = (id: string, mhz: number) =>
  ({
    id,
    label: id,
    enabled: true,
    purpose: 'station',
    centerFrequencyHz: mhz * 1e6,
    occupiedBandwidthHz: 180_000,
    propagation: { type: 'received', powerDbm: -60 },
    modulation: { type: 'wfm', deviationHz: 75_000, preEmphasisUs: 75 },
    content: { type: 'tone', frequencyHz: 1000, level: 0.5 },
  }) as const;
const reservation = (id: string, mhz: number, over: Partial<Reservation> = {}): Reservation => ({
  id,
  label: id,
  mode: 'replacement',
  enabled: true,
  centerFrequencyHz: mhz * 1e6,
  bandwidthHz: 240_000,
  transitionHz: 20_000,
  suppressionDb: 60,
  noise: { type: 'match-surrounding' },
  transmitterIds: [],
  ...over,
});
const env = (over: Partial<RfEnvironment> = {}): RfEnvironment => ({
  schema: 'rftk-rf-environment/1',
  id: 'e1',
  name: 'test',
  timeline: { seed: 1, originS: 0 },
  physicalSources: [{ id: 'radio', kind: 'hackrf', enabled: true }],
  recordedSources: [],
  assets: [],
  transmitters: [station('sim986', 98.6)],
  reservations: [reservation('r986', 98.6, { transmitterIds: ['sim986'] })],
  composition: { outsideReservations: 'additive', overlap: 'merge', limiter: false },
  ...over,
});
const grid = { sampleRateHz: 8e6, centerFrequencyHz: 98e6, usableFraction: 0.8 };
const errors = (e: RfEnvironment) =>
  validateRfEnvironment(e)
    .filter((i) => i.level === 'error')
    .map((i) => i.path);

describe('validateRfEnvironment', () => {
  it('accepts a replacement of one channel and survives a JSON round trip', () => {
    expect(validateRfEnvironment(env())).toEqual([]);
    expect(JSON.parse(JSON.stringify(env()))).toEqual(env());
  });
  it('refuses two masters, no master without a simulated front end, and a missing seed', () => {
    expect(errors(env({ recordedSources: [{ id: 'rec', uri: 'a.sigmf-meta', role: 'master', enabled: true, loop: true }] }))).toContain(
      'physicalSources',
    );
    expect(errors(env({ physicalSources: [] }))).toContain('composition.simulatedFrontEnd');
    expect(errors(env({ timeline: { seed: 1.5, originS: 0 } }))).toContain('timeline.seed');
  });
  it('refuses an transmitter that does not fit the core, an unknown transmitter and a reservation with no core', () => {
    expect(errors(env({ reservations: [reservation('r', 98.6, { transmitterIds: ['sim986'], bandwidthHz: 200_000 })] }))).toContain(
      'reservations[0].transmitterIds',
    );
    expect(errors(env({ reservations: [reservation('r', 98.6, { transmitterIds: ['nope'] })] }))).toContain(
      'reservations[0].transmitterIds',
    );
    expect(errors(env({ transmitters: [], reservations: [reservation('r', 98.6, { bandwidthHz: 50_000 })] }))).toContain(
      'reservations[0].bandwidthHz',
    );
  });
  it('merges overlapping reservations with a warning, or rejects them when the environment says so', () => {
    const two = [reservation('a', 98.6), reservation('b', 98.8)];
    expect(validateRfEnvironment(env({ transmitters: [], reservations: two })).map((i) => i.level)).toEqual(['warning']);
    expect(
      errors(
        env({ transmitters: [], reservations: two, composition: { outsideReservations: 'additive', overlap: 'reject', limiter: false } }),
      ),
    ).toEqual(['reservations[0]']);
  });
  it('warns about an unlisted transmitter inside a reservation', () => {
    const issues = validateRfEnvironment(env({ reservations: [reservation('r986', 98.6)] }));
    expect(issues).toEqual([expect.objectContaining({ level: 'warning', path: 'transmitters[0]' })]);
  });
});

describe('resolveReservations', () => {
  it('keeps the reservation at its absolute frequency with both transitions inside it', () => {
    const { regions, states } = resolveReservations([reservation('r', 98.6)], grid);
    expect(states.r).toBe('active');
    expect(regions).toEqual([
      expect.objectContaining({
        loHz: 98.48e6,
        hiHz: 98.72e6,
        coreLoHz: 98.5e6,
        coreHiHz: 98.7e6,
        transitionLoHz: 20_000,
        transitionHiHz: 20_000,
        reservationIds: ['r'],
      }),
    ]);
  });
  it('does not move when the receiver retunes; only its state changes', () => {
    const r = [reservation('r', 98.6)];
    const far = resolveReservations(r, { ...grid, centerFrequencyHz: 110e6 });
    expect(far).toEqual({ regions: [], states: { r: 'inactive' } });
    const back = resolveReservations(r, { ...grid, centerFrequencyHz: 99e6 });
    expect(back.regions[0]).toEqual(expect.objectContaining({ loHz: 98.48e6, hiHz: 98.72e6 }));
  });
  it('handles a reservation cut by the edge of the usable band', () => {
    // Usable band 94.8 to 101.2 MHz
    const cutTransition = resolveReservations([reservation('r', 101.09)], grid);
    expect(cutTransition.states.r).toBe('partial');
    expect(cutTransition.regions[0]).toEqual(
      expect.objectContaining({ hiHz: 101.2e6, coreHiHz: 101.19e6, transitionHiHz: 0, transitionLoHz: 20_000 }),
    );
    const cutCore = resolveReservations([reservation('r', 101.15)], grid);
    expect(cutCore.states.r).toBe('out-of-band');
    expect(cutCore.regions[0]).toEqual(expect.objectContaining({ hiHz: 101.2e6, coreHiHz: 101.2e6, transitionHiHz: 0 }));
  });
  it('merges overlapping and touching reservations into one region with the deepest suppression and the top noise rule', () => {
    const a = reservation('a', 98.6, { suppressionDb: 50, noise: { type: 'fixed', densityDbmHz: -150 } });
    const b = reservation('b', 98.8, { suppressionDb: 70, priority: 2, noise: { type: 'none' } });
    const c = reservation('c', 99.04);
    const d = reservation('d', 100.0);
    const { regions } = resolveReservations([d, c, b, a], grid);
    expect(regions.map((x) => x.reservationIds)).toEqual([['c', 'b', 'a'], ['d']]);
    expect(regions[0]).toEqual(expect.objectContaining({ loHz: 98.48e6, hiHz: 99.16e6, suppressionDb: 70, noise: { type: 'none' } }));
  });
  it('ignores a disabled reservation', () => {
    expect(resolveReservations([reservation('r', 98.6, { enabled: false })], grid)).toEqual({ regions: [], states: { r: 'inactive' } });
  });
});

describe('classifyEnvironment', () => {
  it('names the composition, which sets the default grading approach', () => {
    expect(classifyEnvironment(env())).toBe('hybrid-replacement');
    expect(classifyEnvironment(env({ reservations: [] }))).toBe('hybrid-additive');
    expect(classifyEnvironment(env({ transmitters: [], reservations: [] }))).toBe('live-only');
    const sim = env({
      physicalSources: [],
      composition: {
        outsideReservations: 'additive',
        overlap: 'merge',
        limiter: false,
        simulatedFrontEnd: { noiseFigureDb: 6, fullScaleDbm: -20, bits: 8 },
      },
    });
    expect(classifyEnvironment(sim)).toBe('simulated');
    const rec = env({
      physicalSources: [],
      recordedSources: [{ id: 'rec', uri: 'a.sigmf-meta', role: 'master', enabled: true, loop: true }],
    });
    expect(classifyEnvironment(rec)).toBe('recorded-hybrid');
    expect(DEFAULT_GRADING[classifyEnvironment(env())]).toBe('controlled-with-validation');
  });
});

describe('levelReference', () => {
  const g = { lna: 32, vga: 36 };
  const profile: CalibrationProfile = {
    schema: 'rftk-calibration-profile/1',
    id: 'p',
    state: 'calibrated',
    device: { kind: 'hackrf', serial: 'x' },
    points: [
      { frequencyHz: 100e6, gains: g, fullScaleDbm: -40, uncertaintyDb: 1 },
      { frequencyHz: 200e6, gains: g, fullScaleDbm: -38, uncertaintyDb: 1.5 },
    ],
    gainSlopes: { lna: -1, vga: -1 },
  };
  it('is unknown without a profile', () => {
    expect(levelReference(null, 100e6, g)).toEqual({ state: 'unknown', fullScaleDbm: null, uncertaintyDb: null });
  });
  it('interpolates in frequency at a measured gain configuration and stays calibrated', () => {
    expect(levelReference(profile, 150e6, g)).toEqual({ state: 'calibrated', fullScaleDbm: -39, uncertaintyDb: 1.5 });
    expect(levelReference(profile, 50e6, g).fullScaleDbm).toBe(-40);
    expect(levelReference(profile, 900e6, g).fullScaleDbm).toBe(-38);
  });
  it('is only nominal at a gain configuration that was not measured', () => {
    expect(levelReference(profile, 100e6, { lna: 40, vga: 36 })).toEqual({ state: 'nominal', fullScaleDbm: -48, uncertaintyDb: null });
    const { gainSlopes: _slopes, ...noSlopes } = profile;
    expect(levelReference(noSlopes, 100e6, { lna: 40, vga: 36 }).state).toBe('unknown');
  });
  it('is nominal when the profile is nominal or a point has no uncertainty', () => {
    expect(levelReference({ ...profile, state: 'nominal' }, 100e6, g).state).toBe('nominal');
  });
});

describe('continuityVerdict', () => {
  const clean: ContinuityReport = {
    samplesDelivered: '4800000000',
    elapsedNs: '600000000000',
    nominalSampleRateHz: 8e6,
    applicationLostSamples: '0',
    ringDroppedFrames: 0,
    dspOverruns: 0,
    transportFailures: 0,
    transportShortTransfers: 0,
    discontinuities: 0,
    deviceOverrunEvents: null,
    deviceLongestOverrunBytes: null,
    deviceSentMinusHostBytes: null,
    unknownLossEvents: 0,
    rateErrorPpm: 3,
    rateErrorUncertaintyPpm: 30,
    audioUnderruns: 0,
  };
  const blind = { device: 'none', transport: 'detected', application: 'exact' } as const;
  it('says "detected", not "proven", when the device cannot be observed', () => {
    expect(continuityVerdict(clean, blind)).toBe('no-loss-detected');
  });
  it('says "proven" only with device counters read and equal byte counts', () => {
    expect(continuityVerdict({ ...clean, deviceOverrunEvents: 0, deviceSentMinusHostBytes: 0 }, blind)).toBe('no-loss-proven');
    expect(continuityVerdict({ ...clean, deviceOverrunEvents: 0 }, blind)).toBe('no-loss-detected');
  });
  const read = { ...clean, deviceOverrunEvents: 0, deviceLongestOverrunBytes: 0, deviceSentMinusHostBytes: 0 };
  it('never proves anything from a nonzero byte difference, in either direction', () => {
    expect(continuityVerdict(read, blind)).toBe('no-loss-proven');
    expect(continuityVerdict({ ...read, deviceSentMinusHostBytes: 1 }, blind)).toBe('loss');
    expect(continuityVerdict({ ...read, deviceSentMinusHostBytes: -1 }, blind)).toBe('inconsistent');
    expect(continuityVerdict({ ...read, deviceSentMinusHostBytes: -262144 }, blind)).toBe('inconsistent');
    // a seen loss still wins over a nonsense reading
    expect(continuityVerdict({ ...read, deviceSentMinusHostBytes: -1, deviceOverrunEvents: 2 }, blind)).toBe('loss');
  });
  it('does not take a declared capability as proof when the counters were not read', () => {
    const exact = { device: 'exact', transport: 'exact', application: 'exact' } as const;
    expect(continuityVerdict(clean, exact)).toBe('no-loss-detected');
    expect(continuityVerdict({ ...clean, deviceOverrunEvents: 0 }, exact)).toBe('no-loss-detected');
    expect(continuityVerdict({ ...clean, deviceSentMinusHostBytes: 0 }, exact)).toBe('no-loss-detected');
    expect(continuityVerdict(read, exact)).toBe('no-loss-proven');
  });
  it('calls contradictory or invalid readings inconsistent', () => {
    for (const over of [
      { deviceLongestOverrunBytes: 3072 }, // a size with zero events
      { deviceOverrunEvents: null, deviceLongestOverrunBytes: 0 }, // a size with no event counter
      { deviceOverrunEvents: -1 },
      { deviceOverrunEvents: 0.5 },
      { deviceOverrunEvents: Number.NaN },
      { deviceSentMinusHostBytes: Number.NaN },
      { deviceSentMinusHostBytes: 0.5 },
      { ringDroppedFrames: -1 },
      { transportFailures: Number.NaN },
      { applicationLostSamples: '-5' },
      { applicationLostSamples: 'many' },
    ]) {
      expect(continuityVerdict({ ...read, ...over }, blind), JSON.stringify(over)).toBe('inconsistent');
    }
  });
  it('reports any single loss', () => {
    for (const over of [
      { applicationLostSamples: '1' },
      { ringDroppedFrames: 1 },
      { transportShortTransfers: 1 },
      { deviceOverrunEvents: 1 },
      { unknownLossEvents: 1 },
      { deviceSentMinusHostBytes: 512 },
    ]) {
      expect(continuityVerdict({ ...clean, ...over }, blind)).toBe('loss');
    }
  });
});

describe('judgeConditions', () => {
  const need = { maxResidualDbc: -30, snrDb: { target: 20, toleranceDb: 3 }, maxClippedFraction: 0.001 };
  const got = { reservationId: 'r', state: 'active', residualDbc: -45, snrDb: 21, clippedFraction: 0 } as const;
  it('is met when every condition was measured inside tolerance', () => {
    expect(judgeConditions(need, got)).toEqual({ state: 'met', reasons: [] });
  });
  it('suspends grading and says why when a condition fails', () => {
    const v = judgeConditions(need, { ...got, residualDbc: -12, clippedFraction: 0.02 });
    expect(v.state).toBe('not-met');
    expect(v.reasons).toHaveLength(2);
  });
  it('never calls unmeasured conditions met', () => {
    expect(judgeConditions(need, { ...got, snrDb: null }).state).toBe('unverifiable');
  });
  it('is not met when the reserved channel is outside the received band', () => {
    expect(judgeConditions(need, { ...got, state: 'out-of-band' }).state).toBe('not-met');
  });
});

describe('content-driven transmitters', () => {
  const SHA = 'a'.repeat(64);
  const song: ContentAsset = {
    id: 'song',
    kind: 'audio',
    uri: 'assets/song.mp3',
    sha256: SHA,
    mediaType: 'audio/mpeg',
    bytes: 3_000_000,
    durationS: 180,
  };
  const ident: ContentAsset = { id: 'ident', kind: 'audio', uri: 'assets/ident.opus', sha256: 'b'.repeat(64), durationS: 10 };
  const fm = (over: Partial<VirtualTransmitter> = {}): VirtualTransmitter => ({
    ...station('music', 98.6),
    content: { type: 'asset', assetId: 'song', loop: true },
    ...over,
  });

  it('refers to compressed assets by id and hash, and never embeds audio or IQ', () => {
    const e = env({ assets: [song], transmitters: [fm()], reservations: [] });
    expect(validateRfEnvironment(e)).toEqual([]);
    expect(JSON.stringify(e).length).toBeLessThan(2000);
    expect(RENDERING.persistGeneratedIq).toBe(false);
  });
  it('refuses a missing asset, a missing hash, and looping audio whose length is unknown', () => {
    expect(errors(env({ assets: [], transmitters: [fm()], reservations: [] }))).toEqual(['transmitters[0].content']);
    expect(errors(env({ assets: [{ ...song, sha256: 'nope' }], transmitters: [fm()], reservations: [] }))).toEqual(['assets[0].sha256']);
    const { durationS: _d, ...noLength } = song;
    expect(errors(env({ assets: [noLength], transmitters: [fm()], reservations: [] }))).toEqual(['transmitters[0].content']);
  });
  it('lets several transmitters share one asset and flags the same bytes stored twice', () => {
    const two = env({ assets: [song], transmitters: [fm(), fm({ id: 'relay', centerFrequencyHz: 99.4e6 })], reservations: [] });
    expect(validateRfEnvironment(two)).toEqual([]);
    const dup = env({ assets: [song, { ...song, id: 'copy' }], transmitters: [fm()], reservations: [] });
    expect(validateRfEnvironment(dup)).toEqual([expect.objectContaining({ level: 'warning', path: 'assets[1]' })]);
  });
  it('keeps a station on its timeline while the receiver is elsewhere, and finds its place on return', () => {
    const tx = fm();
    // Tuned away for an hour: dormant, nothing rendered
    expect(transmitterActivity(tx, { ...grid, centerFrequencyHz: 146e6 }, 3600)).toBe('dormant');
    expect(transmitterActivity(tx, grid, 3600)).toBe('rendering');
    // 3725 s into a 180 s song on loop: 125 s in. No state was carried to know that.
    expect(contentPosition(tx, [song], 3725)).toEqual({ assetId: 'song', offsetS: 125, item: 0 });
    expect(contentPosition(fm({ content: { type: 'asset', assetId: 'song', loop: false } }), [song], 3725)).toBeNull();
  });
  it('walks a playlist with gaps from scene time alone', () => {
    const tx = fm({ content: { type: 'playlist', loop: true, items: [{ assetId: 'song', gapS: 2 }, { assetId: 'ident' }] } });
    expect(contentPosition(tx, [song, ident], 100)).toEqual({ assetId: 'song', offsetS: 100, item: 0 });
    expect(contentPosition(tx, [song, ident], 181)).toEqual({ assetId: null, offsetS: 1, item: 0 });
    expect(contentPosition(tx, [song, ident], 185)).toEqual({ assetId: 'ident', offsetS: 3, item: 1 });
    expect(contentPosition(tx, [song, ident], 192 + 50)).toEqual({ assetId: 'song', offsetS: 50, item: 0 });
  });
  it('follows a repeating schedule', () => {
    const tx = fm({ schedule: { startS: 60, stopS: 120, periodS: 600 } });
    expect(transmitterActivity(tx, grid, 30)).toBe('off-air');
    expect(transmitterActivity(tx, grid, 90)).toBe('rendering');
    expect(transmitterActivity(tx, grid, 300)).toBe('off-air');
    expect(contentPosition(tx, [song], 690)).toEqual({ assetId: 'song', offsetS: 30, item: 0 });
    expect(transmitterActivity({ ...tx, enabled: false }, grid, 90)).toBe('disabled');
  });
  it('derives received power from a path', () => {
    expect(receivedPowerDbm({ type: 'path', eirpDbm: 50, pathLossDb: 110, receiveGainDb: 2 })).toBe(-58);
  });
  it('distinguishes a compact simulated session from a hardware IQ session', () => {
    const sim = env({
      physicalSources: [],
      assets: [song],
      transmitters: [fm()],
      reservations: [],
      composition: {
        outsideReservations: 'additive',
        overlap: 'merge',
        limiter: false,
        simulatedFrontEnd: { noiseFigureDb: 6, fullScaleDbm: -20, bits: 8 },
      },
    });
    const record: SessionRecord = {
      schema: 'rftk-session/1',
      kind: 'compact-simulated',
      assets: [{ id: 'song', sha256: SHA, bytes: 3_000_000, packaged: false }],
      environment: sim,
      environmentSha256: 'c'.repeat(64),
      engine: { build: 'test', backend: 'wasm-simd', blockSamples: 131072 },
      grid,
      calibration: [],
      events: [{ atSample: '80000000', kind: 'control', path: 'vfo.a.frequencyHz', value: 98.6e6 }],
      hardwareRecordings: [],
      containsSynthetic: true,
    };
    expect(validateSessionRecord(record)).toEqual([]);
    // The whole replayable session, without the 3 MB asset, is a few kilobytes
    expect(JSON.stringify(record).length).toBeLessThan(4000);
    const hybrid = { ...record, environment: env({ assets: [song], transmitters: [fm()], reservations: [] }) };
    expect(validateSessionRecord(hybrid).map((i) => i.path)).toEqual(['kind']);
    expect(validateSessionRecord({ ...hybrid, kind: 'hardware-iq' }).map((i) => i.path)).toEqual(['hardwareRecordings']);
    expect(validateSessionRecord({ ...record, assets: [] }).map((i) => i.path)).toEqual(['assets']);
  });
});
