import { describe, expect, it } from 'vitest';
import { KLSAT_TELEMETRY, enumName, equipmentOf, thermalOf } from '../src/telemetry';
import type { CraftStatus, Housekeeping } from '../src/codec';

const soc = { physical: 1, simulated: 2, effective: 3, source: 2, policy: 1, quality: 0, sampleAgeMs: 0 };
const hk = (o: Partial<Housekeeping> = {}): Housekeeping => ({
  kind: 'housekeeping', seq: 0, utcMs: 0, playback: false, mode: 1, missionElapsedS: 0, contact: 1, sun: 1, linkMode: 1, channels: [soc], imageCount: 0, lastImageId: 0,
  captureState: 0, recorderDepth: 0, bootCount: 1, ...o,
});
const status = (modeReason?: number): CraftStatus => ({
  kind: 'craftStatus', seq: 0, utcMs: 0, playback: false, wheelRpm: [0, 0, 0], dipoleAm2: [0, 0, 0], panelW: [], source: 2,
  ...(modeReason === undefined ? {} : { control: { mode: 0, modeReason, sunAngleDeg: null } }),
});
const { notices, lostBetween, contact, linkMode, trend } = KLSAT_TELEMETRY;

describe('KLSAT telemetry', () => {
  it('reads link mode, contact and state of charge from housekeeping', () => {
    expect([0, 1, 2].map((m) => linkMode(hk({ linkMode: m })))).toEqual(['ENGINEERING', 'MISSION', 'MISSION']);
    expect(contact(hk())).toEqual({ text: enumName('contact', 1), yes: true }); expect([0, 2].map((c) => contact(hk({ contact: c })).yes)).toEqual([false, false]);
    expect(trend(hk())).toEqual({ physical: 1, simulated: 2, effective: 3 });
  });
  it('logs the first frame, then changes of mode and contact', () => {
    expect(notices(hk(), null)).toEqual([{ kind: 'first_frame', detail: { mode: enumName('mode', 1) } }]);
    expect(notices(hk(), hk({ missionElapsedS: 9 }))).toEqual([]);
    expect(notices(hk({ mode: 2, contact: 0 }), hk())).toEqual([{ kind: 'mode_changed', detail: { mode: enumName('mode', 2) } }, { kind: 'contact_changed', detail: { contact: enumName('contact', 0) } }]);
  });
  it('logs the low battery safe mode once', () => {
    const low = [{ kind: 'low_battery_safe' }];
    expect(notices(status(2), null)).toEqual(low); expect(notices(status(2), status(1))).toEqual(low); expect(notices(status(2), status())).toEqual(low);
    expect(notices(status(2), status(2))).toEqual([]); expect(notices(status(), null)).toEqual([]);
  });
  it('counts lost packets in a 14-bit count, and none when the count went back', () => {
    expect([[5, 6], [16383, 0], [5, 5], [5, 7], [16383, 1], [9000, 0], [100, 0], [0, 7999], [0, 8000]].map(([a, b]) => lostBetween(a, b))).toEqual([0, 0, 0, 1, 1, 7383, 0, 7998, 0]);
  });
  it('says how the equipment is set, and what is not fitted', () => {
    expect(equipmentOf([1, 1, 1, 1])).toEqual({ heater: 'ON', gyro: 'SPARE', downlinkRate: 'LOW', cameraCover: 'CLOSED' });
    expect(equipmentOf([0, 255, 9, 255])).toEqual({ heater: 'AUTO', gyro: null, downlinkRate: 'UNKNOWN', cameraCover: null });
    expect(equipmentOf(undefined)).toBeNull();
  });
  it('splits the temperatures into faces and inside, and names unknown codes', () => {
    expect(thermalOf({ tempC: [1, 2, 3, 4, 5, 6, 7], heaterOn: true })).toEqual({ faces: [1, 2, 3, 4, 5, 6], inside: 7, heaterOn: true }); expect(thermalOf(undefined)).toBeNull();
    expect(enumName('mode', 99)).toBe('?99');
  });
});
