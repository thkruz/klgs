// Builds vectors/frames.json. Byte fields are hex strings and large counts are decimal strings.
import {
  TcSegmenter, TmSender, encodeAsciiTime, encodeCds, encodeClcw, encodeControlFrame, encodeCuc, encodeIdlePacket, encodeSpacePacket, encodeTcFrame, encodeTmFrame, appendCrc16,
} from '../src';
import type { Clcw, ControlCommand, TmFrameFields } from '../src';
import { count, hex } from './util';

export interface Case { name: string; op: string; source: string; fields: Record<string, unknown>; bytes: string }

const json = (v: unknown): unknown =>
  v instanceof Uint8Array ? hex(v)
    : typeof v === 'bigint' ? v.toString()
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, json(x)])) : v;

export function vectors(): Case[] {
  const cases: Case[] = [];
  const add = (name: string, op: string, source: string, fields: object, bytes: Uint8Array) =>
    cases.push({ name, op, source, fields: json(fields) as Record<string, unknown>, bytes: hex(bytes) });

  const data = new TextEncoder().encode('123456789');
  add('crc-check', 'appendCrc16', 'published case: check value 0x29b1 of CRC-16/IBM-3740', { data }, appendCrc16(data));

  const packet = { type: 0 as const, secondaryHeader: false, apid: 0x123, sequenceFlags: 3, sequenceCount: 42, data: count(16) };
  add('packet-tm', 'encodeSpacePacket', 'own code', packet, encodeSpacePacket(packet));
  const tc = { ...packet, type: 1 as const, secondaryHeader: true, sequenceCount: 16383, data: count(64, 7) };
  add('packet-tc', 'encodeSpacePacket', 'own code', tc, encodeSpacePacket(tc));
  for (const length of [7, 64]) add(`packet-idle-${length}`, 'encodeIdlePacket', 'own code', { length, sequenceCount: 1, pattern: 0x55 }, encodeIdlePacket(length, 1));

  const cuc = { level: 1 as const, seconds: 2_145_916_800n, coarseOctets: 4, fraction: 0x800000n, fineOctets: 3 };
  add('cuc-4-3', 'encodeCuc', 'own code', cuc, encodeCuc(cuc));
  const long = { level: 2 as const, seconds: 0x0102030405n, coarseOctets: 5, fraction: 0x01020304n, fineOctets: 4 };
  add('cuc-extended', 'encodeCuc', 'own code', long, encodeCuc(long));
  const cds = { level: 1 as const, day: 25000, dayOctets: 2 as const, msOfDay: 45_296_789, resolution: 'ms' as const, subMs: 0 };
  add('cds-16-ms', 'encodeCds', 'own code', cds, encodeCds(cds));
  const fine = { ...cds, dayOctets: 3 as const, resolution: 'ps' as const, subMs: 123_456_789 };
  add('cds-24-ps', 'encodeCds', 'own code', fine, encodeCds(fine));
  const ascii = { year: 1988, month: 1, day: 18, hour: 17, minute: 20, second: 43, fraction: '123456' };
  add('ascii-a', 'encodeAsciiTime', 'published case: example of 301.0-B-4 3.5.1.1', ascii, new TextEncoder().encode(encodeAsciiTime(ascii)));

  const ocf = encodeClcw({ statusField: 0, copInEffect: 1, vcid: 0, noRf: false, noBitLock: false, lockout: false, wait: false, retransmit: false, farmB: 1, reportValue: 17 });
  const tm = (name: string, fields: TmFrameFields) => add(name, 'encodeTmFrame', 'own code', { ...fields, fecf: true }, encodeTmFrame(fields, { fecf: true }));
  const head = { scid: 0x0a1, vcid: 0, mcCount: 12, vcCount: 34, firstHeaderPointer: 0, ocf };
  const fill = (length: number) => {
    const first = encodeSpacePacket({ ...packet, data: count(100) });
    const out = new Uint8Array(length);
    out.set(first);
    out.set(encodeIdlePacket(length - first.length), first.length);
    return out;
  };
  tm('tm-1115-clear', { ...head, data: fill(1103) });
  tm('tm-1115-security', { ...head, securityHeader: count(14, 0xa0), data: fill(1073), securityTrailer: count(16, 0xb0) });
  const sender = new TmSender({ scid: 0x0a1, frameLength: 1115, fecf: true, idleVc: 7, ocf: () => ocf });
  add('tm-1115-oid', 'TmSender.idleFrame', 'own code; data field by 132.0-B-3 4.1.4.6.2', { scid: 0x0a1, vcid: 7, mcCount: 0, vcCount: 0, ocf }, sender.idleFrame());

  const segmented = { scid: 0x0a1, segmentHeader: { sequenceFlags: 3, mapId: 0 }, data: encodeSpacePacket(tc) };
  const frame = (name: string, fields: Parameters<typeof encodeTcFrame>[0]) => add(name, 'encodeTcFrame', 'own code', { ...fields, fecf: true }, encodeTcFrame(fields, { fecf: true }));
  frame('tc-ad', { ...segmented, bypass: false, controlCommand: false, vcid: 0, sequenceNumber: 5 });
  frame('tc-bd', { ...segmented, bypass: true, controlCommand: false, vcid: 1, sequenceNumber: 0 });
  frame('tc-ad-security', { ...segmented, bypass: false, controlCommand: false, vcid: 0, sequenceNumber: 6, securityHeader: count(6, 0xc0), securityTrailer: count(16, 0xd0) });
  const bc = (name: string, command: ControlCommand) =>
    add(name, 'encodeControlFrame', 'own code; command octets by 232.0-B-4 4.1.3.3', { command, scid: 0x0a1, vcid: 0, fecf: true }, encodeControlFrame(command, { scid: 0x0a1, vcid: 0 }, { fecf: true }));
  bc('tc-bc-unlock', { type: 'unlock' });
  bc('tc-bc-set-vr', { type: 'setVr', vr: 200 });

  const unit = encodeSpacePacket({ ...tc, data: count(90) });
  new TcSegmenter({ maxData: 40 }).segment(unit, 0).forEach((s, i) => {
    const fields = { bypass: false, controlCommand: false, scid: 0x0a1, vcid: 0, sequenceNumber: 7 + i, segmentHeader: s.segmentHeader, data: s.data };
    add(`tc-segment-${i + 1}`, 'encodeTcFrame', 'own code', { ...fields, fecf: true, unit, maxData: 40 }, encodeTcFrame(fields, { fecf: true }));
  });

  const quiet: Clcw = { statusField: 0, copInEffect: 1, vcid: 0, noRf: false, noBitLock: false, lockout: false, wait: false, retransmit: false, farmB: 0, reportValue: 0 };
  const loud: Clcw = { statusField: 7, copInEffect: 1, vcid: 63, noRf: true, noBitLock: true, lockout: true, wait: true, retransmit: true, farmB: 3, reportValue: 255 };
  for (const [name, c] of [['clcw-nominal', quiet], ['clcw-all-set', loud], ['clcw-lockout', { ...quiet, vcid: 1, lockout: true, reportValue: 9 }]] as const) {
    add(name, 'encodeClcw', 'own code; layout by 232.0-B-4 4.2.1', c, encodeClcw(c));
  }
  return cases;
}
