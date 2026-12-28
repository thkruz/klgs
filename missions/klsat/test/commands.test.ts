import { describe, expect, it } from 'vitest';
import type { ClientMessage, CommandRecord } from '@klgs/mission/api';
import { EQUIPMENT } from '@klgs/mission/equipment';
import dictionary from '../protocol/dictionary.json';
import { KLSAT_COMMANDS, verificationReport } from '../src/commands';
import { OPCODE, decode } from '../src/codec';
import type { Verification, VerificationPayload } from '../src/codec';

const read = (m: object) => KLSAT_COMMANDS.read(m as ClientMessage)!;
const cmd = (name: string, o: object = {}) => read({ type: 'command', name, ...o });
const header = { seq: 3, utcMs: 1_700_000_000_000, commandId: 77 };

describe('reading a console message', () => {
  it('accepts the endpoints of each command field range', () => {
    for (const engineeringIntervalS of [0, 65535]) {
      expect(cmd('SET_MODE', { mode: 2, engineeringIntervalS, confirmed: true }).badArguments).toBe(false);
    }
    for (const imageId of [1, 65535]) expect(cmd('GET_IMAGE', { imageId }).badArguments).toBe(false);
    expect(cmd('GET_IMAGE', { imageId: 65536 }).badArguments).toBe(true);
  });
  it('every command survives the wire with its arguments', () => {
    const cases: [ReturnType<typeof read>, object, object][] = [
      [cmd('PING'), {}, { opcode: OPCODE.PING }],
      [cmd('SET_MODE', { mode: 2, engineeringIntervalS: 10, confirmed: true }), { mode: 2, engineeringIntervalS: 10 }, { opcode: OPCODE.SET_MODE, mode: 2, engineeringIntervalS: 10 }],
      [cmd('GET_IMAGE', { imageId: 9 }), { imageId: 9 }, { opcode: OPCODE.GET_IMAGE, imageId: 9 }],
      [cmd('SET_GPS', { gpsReceiver: true, gpsReal: false }), { gpsReceiver: 1, gpsReal: 0 }, { opcode: OPCODE.SET_GPS, gpsReceiver: true, gpsReal: false }],
      [cmd('SET_POINTING', { pointing: 1 }), { pointing: 1 }, { opcode: OPCODE.SET_POINTING, pointing: 1 }],
      [cmd('SET_EQUIPMENT', { item: 1, setting: 2 }), { item: 1, setting: 2 }, { opcode: OPCODE.SET_EQUIPMENT, item: 1, setting: 2 }],
      [read({ type: 'override', channel: 0, value: 12, durationS: 30 }), { channel: 0, value: 12, durationS: 30 }, { opcode: OPCODE.SET_OVERRIDE, channel: 0, value: 12, durationS: 30 }],
      [read({ type: 'clear_override', channel: 0 }), { channel: 0 }, { opcode: OPCODE.CLEAR_OVERRIDE, channel: 0 }],
      [read({ type: 'fault', fault: 5, active: true }), { fault: 5, active: 1 }, { opcode: OPCODE.SET_FAULT, fault: 5, active: true }],
    ];
    for (const [req, args, packet] of cases) {
      expect(req).toMatchObject({ badArguments: false, unconfirmed: false }); expect(req.args).toEqual(args);
      expect(decode(KLSAT_COMMANDS.encode(req.packet(header)))).toMatchObject({ kind: 'command', ...header, ...packet });
    }
  });
  it('finds arguments that are missing or out of range', () => {
    const bad = [cmd('SET_MODE'), cmd('SET_MODE', { mode: 3 }), cmd('SET_MODE', { mode: 1, engineeringIntervalS: 10 }), cmd('SET_MODE', { mode: 2, engineeringIntervalS: 65536 }), cmd('GET_IMAGE'), cmd('GET_IMAGE', { imageId: 0 }), cmd('SET_GPS', { gpsReceiver: true }),
      cmd('SET_EQUIPMENT'), cmd('SET_EQUIPMENT', { item: 1 }), cmd('SET_EQUIPMENT', { item: 5, setting: 0 }), cmd('SET_EQUIPMENT', { item: 2, setting: 2 }), cmd('SET_EQUIPMENT', { item: 3, setting: 0.5 }),
      cmd('SET_POINTING', { pointing: 3 }), read({ type: 'override', channel: 7, value: 1, durationS: 1 }), read({ type: 'override', channel: 0, value: NaN, durationS: 1 }), read({ type: 'override', channel: 0, value: 1, durationS: 601 }),
      read({ type: 'clear_override', channel: -1 }), read({ type: 'fault', fault: 99, active: true }), read({ type: 'fault', fault: 1 })];
    expect(bad.map((r) => r.badArguments)).toEqual(bad.map(() => true));
  });
  it('SAFE, POWER_SAVE and GPS receiver off need the confirmation', () => {
    const off = { gpsReceiver: false, gpsReal: false };
    expect([cmd('SET_MODE', { mode: 0 }), cmd('SET_MODE', { mode: 2 }), cmd('SET_GPS', off), cmd('SET_MODE', { mode: 1 }), cmd('SET_GPS', { ...off, confirmed: true })].map((r) => r.unconfirmed)).toEqual([true, true, true, false, false]);
  });
  it('the equipment list says the same as the protocol dictionary', () => {
    const e = dictionary.enums as unknown as Record<string, Record<string, string>>; const groups = ['heaterSetting', 'gyroSetting', 'downlinkRateSetting', 'cameraCoverSetting'];
    expect(Object.fromEntries(EQUIPMENT.map((x) => [x.item, x.key]))).toEqual(e.equipment);
    // 255 is a reading (not fitted), not a setting to send
    EQUIPMENT.forEach((x, i) => expect(Object.fromEntries(x.settings.map((s, n) => [n, s]))).toEqual(Object.fromEntries(Object.entries(e[groups[i]]).filter(([n]) => n !== '255'))));
  });
  it('is null for anything else', () => { expect(cmd('BOGUS')).toBeNull(); expect(read({ type: 'poll' })).toBeNull(); });
  it('a command hold never stops SAFE, and nothing else is exempt', () => {
    expect([0, 1, 2].map((mode) => KLSAT_COMMANDS.neverHeld(OPCODE.SET_MODE, { mode }))).toEqual([true, false, false]);
    expect(KLSAT_COMMANDS.neverHeld(OPCODE.PING, {})).toBe(false);
  });
  it('a resend asks for the same authority as the command', () => {
    const rec = { name: 'SET_MODE', args: { mode: 0 } } as unknown as CommandRecord;
    expect(cmd('SET_MODE', { mode: 0 }).authority('operator', 'EPS')).toBe('only the FLIGHT position may command SAFE');
    expect(KLSAT_COMMANDS.resendAuthority(rec, 'operator', 'EPS')).toBe('only the FLIGHT position may command SAFE');
    expect(KLSAT_COMMANDS.resendAuthority(rec, 'operator', 'FLIGHT')).toBeNull();
  });
});

describe('a verification in words', () => {
  const v = (stage: number, reason = 0, payload: VerificationPayload = { type: 'none' }) => verificationReport({ kind: 'verification', seq: 0, utcMs: 0, playback: false, commandId: 5, stage, reason, payload } as Verification);
  it('names the stage and the reason', () => {
    expect(v(1)).toEqual({ commandId: 5, stage: 'accepted', reason: null, duplicate: false, payloadText: null });
    expect(v(3, 5)).toMatchObject({ stage: 'rejected', reason: 'DUPLICATE', duplicate: true }); expect(v(3, 3)).toMatchObject({ reason: 'WRONG_MODE', duplicate: false });
    expect(v(8, 99)).toMatchObject({ stage: '?8', reason: '?99' });
  });
  it('describes the payload', () => {
    expect(v(2, 0, { type: 'capture', imageId: 4 }).payloadText).toBe('image 4'); expect(v(2, 0, { type: 'getImage', imageId: 4, chunkCount: 9 }).payloadText).toBe('image 4, 9 chunks');
    expect(v(2, 0, { type: 'list', images: [] }).payloadText).toBe('no images');
    expect(v(2, 0, { type: 'list', images: [{ imageId: 1, length: 10, crc32: 0xab, capturedUtcMs: Date.UTC(2026, 0, 1, 2, 3, 4) }] }).payloadText).toBe('#1 (10 B, CRC-32 000000ab, captured 02:03:04Z)');
  });
});
