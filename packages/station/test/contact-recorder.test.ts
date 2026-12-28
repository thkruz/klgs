import { describe, expect, it } from 'vitest';
import { CONTACTS_KEPT, ContactRecorder } from '../src';
import type { ContactReading, ContactRecorderSnapshot, PredictedPass } from '../src';

const T0 = Date.UTC(2026, 11, 19, 6);
const pass = (startS: number): PredictedPass => ({ aosMs: T0 + startS * 1000, losMs: T0 + (startS + 600) * 1000, maxElevationDeg: 42 });

/** A recorder that gets one reading per second. Times are seconds after T0. */
function rig(saved?: ContactRecorderSnapshot, startS = 0, passes = [pass(100)]) {
  const recorder = new ContactRecorder(saved); let s = startS;
  const read = (o: Partial<ContactReading> = {}) => recorder.update({ nowMs: T0 + s * 1000, runMs: s * 1000, signal: null, dishElevationDeg: 10, passes, ...o });
  /** Reads until `endS`, with this margin. Null: no signal. */
  const until = (endS: number, marginDb: number | null, dishElevationDeg = 10) => {
    for (; s < endS; s++) read({ signal: marginDb === null ? null : { marginDb, carrierDbm: marginDb - 110 }, dishElevationDeg });
  };
  return { recorder, read, until, skip: (n: number) => { s += n; }, last: () => recorder.records()[0] };
}

describe('the contact record', () => {
  it('keeps the measured values apart from the predicted ones', () => {
    const r = rig();
    r.until(105, null); r.until(130, -2, 5); r.until(400, 12, 41.5); r.until(690, 3, 20); r.until(800, null);
    expect(r.recorder.records()).toEqual([{
      id: 1, open: false, interrupted: false, predicted: pass(100),
      measured: { aosMs: T0 + 105_000, losMs: T0 + 689_000, maxElevationDeg: 41.5, peakCarrierDbm: -98, peakMarginDb: 12, minMarginDb: -2 },
      lockedS: 560, weakS: 25, noSignalS: 15,
      downlinkFrames: { received: 0, lost: 0 }, uplinkFrames: { sent: 0 }, commands: { sent: 0, acknowledged: 0, rejected: 0 },
    }]);
  });

  it('reports no elevation above the zenith', () => {
    const r = rig(); r.until(300, 12, 90.5);
    expect(r.last().measured.maxElevationDeg).toBe(90);
  });

  it('writes down a pass without any signal', () => {
    const r = rig(); r.until(800, null);
    expect(r.last()).toMatchObject({ open: false, measured: { aosMs: null, losMs: null, maxElevationDeg: null, minMarginDb: null }, lockedS: 0, noSignalS: 600 });
  });

  it('starts with an early signal and ends with a late one', () => {
    const r = rig(); r.until(90, null); r.until(710, 5); r.until(720, null); r.until(725, 5); r.until(740, null);
    expect(r.last()).toMatchObject({ open: true, predicted: pass(100), measured: { aosMs: T0 + 90_000, losMs: null } });
    r.until(800, null);
    expect(r.last()).toMatchObject({ id: 1, open: false, measured: { losMs: T0 + 724_000 }, noSignalS: 10 });
  });

  it('records a signal that no pass predicts', () => {
    const r = rig(undefined, 0, []); r.until(10, null); r.until(60, 5); r.until(120, null);
    expect(r.last()).toMatchObject({ predicted: null, open: false, measured: { aosMs: T0 + 10_000, losMs: T0 + 59_000 } });
  });

  it('does not open the same pass again when a new schedule moves it a little', () => {
    const r = rig(); r.until(800, 5); r.until(850, null);
    r.read({ passes: [pass(103)] }); r.until(900, null);
    expect(r.recorder.records()).toHaveLength(1);
  });

  it('counts the frames that a gap in the sequence shows, except before the first frame of a stream', () => {
    const r = rig(); r.until(50, null); r.recorder.frameReceived(1, 7);
    r.until(110, 5);
    r.recorder.frameReceived(1, 40); r.recorder.frameReceived(1, 0); r.recorder.frameReceived(1, 3); r.recorder.frameReceived(2, 9); r.recorder.frameSent();
    expect(r.last()).toMatchObject({ downlinkFrames: { received: 4, lost: 3 }, uplinkFrames: { sent: 1 } });
  });

  it('counts a command once, and its answer also after the contact', () => {
    const r = rig(); r.until(110, 5);
    r.recorder.commandSent(8); r.recorder.commandSent(8); r.recorder.commandSent(9);
    r.until(690, 5); r.until(800, null);
    r.recorder.commandAnswered(8); r.recorder.commandAnswered(8); r.recorder.commandAnswered(77, true);
    expect(r.last().commands).toEqual({ sent: 2, acknowledged: 1, rejected: 0 });
    r.recorder.commandAnswered(9, true); r.recorder.commandAnswered(9, true);
    expect(r.last().commands).toEqual({ sent: 2, acknowledged: 2, rejected: 1 });
  });

  it('goes on after a restart in the same contact, without the time in between', () => {
    const first = rig(); first.until(95, null); first.until(200, 5);
    const second = rig(JSON.parse(JSON.stringify(first.recorder.snapshot())), 260); second.until(690, 5); second.until(800, null);
    expect(second.recorder.records()).toHaveLength(1);
    expect(second.last()).toMatchObject({ id: 1, interrupted: true, open: false, measured: { aosMs: T0 + 95_000 }, noSignalS: 11 });
    expect(second.last().lockedS).toBeCloseTo(first.last().lockedS + 429, 6);
  });

  it('closes a contact that ended while the station was off, and opens the next', () => {
    const passes = [pass(100), pass(6000)];
    const first = rig(undefined, 0, passes); first.until(95, null); first.until(200, 5);
    const second = rig(first.recorder.snapshot(), 6100, passes); second.until(6110, 5);
    expect(second.recorder.records()).toMatchObject([
      { id: 2, open: true, interrupted: true, predicted: pass(6000) },
      { id: 1, open: false, interrupted: true, predicted: pass(100), measured: { losMs: T0 + 199_000 } },
    ]);
  });

  it('closes exactly thirty seconds after the predicted end when the signal is gone', () => {
    const r = rig();
    r.until(100, null); r.until(690, 5); r.until(730, null);
    expect(r.last().open).toBe(true);
    r.read();
    expect(r.last().open).toBe(false);
  });

  it('keeps a contact continuous at the UTC correction and forward-step limits', () => {
    const r = rig();
    r.until(95, null); r.until(300, 5);
    r.read({ nowMs: T0 + 289_000 });
    expect(r.last()).toMatchObject({ interrupted: false, open: true });
    r.read({ nowMs: T0 + 359_000, runMs: 301_000, signal: { marginDb: 5, carrierDbm: -105 } });
    expect(r.last()).toMatchObject({ interrupted: false, open: true, lockedS: 264 });
  });

  it('ignores a small step back of the clock', () => {
    const r = rig(); r.until(95, null); r.until(300, 5); r.skip(-3); r.until(400, 5);
    expect(r.last()).toMatchObject({ interrupted: false, open: true, lockedS: 304 });
    expect(r.recorder.records()).toHaveLength(1);
  });

  it('keeps the last 50', () => {
    const passes = Array.from({ length: CONTACTS_KEPT + 5 }, (_, i) => pass(100 + i * 1000));
    const r = rig(undefined, 0, passes); r.until(CONTACTS_KEPT * 1000 + 5000, null);
    const records = r.recorder.records();
    expect(records).toHaveLength(CONTACTS_KEPT);
    expect([records[0].id, records.at(-1)!.id]).toEqual([CONTACTS_KEPT + 5, 6]);
  });
});
