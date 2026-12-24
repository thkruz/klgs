// Generates ../protocol/fixtures.json from the TypeScript codec. Run: npm run fixtures
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { encodeSpacePacket } from '@klgs/link-frames';
import { encodeEp } from '@klgs/link-security';
import { encode, decode, toHex, fromHex, crc32, OPCODE } from '@klgs/mission-klsat/codec';
import type { ChannelSample, Command, Packet } from '@klgs/mission-klsat/codec';

const T0 = 1797638400000; // 2026-12-19T00:00:00.000Z
const IMG_CRC = crc32(fromHex('ffd8ffe000104a46'));
const ch = (physical: number | null, simulated: number | null, effective: number | null, source: number, policy: number, quality = 0, age = 120): ChannelSample =>
  ({ physical, simulated, effective, source, policy, quality, sampleAgeMs: age });

const hk = (seq: number, playback: boolean, utcMs: number, extra: Partial<Packet> = {}): Packet => ({
  kind: 'housekeeping', seq, utcMs, playback, mode: 1, missionElapsedS: 300, contact: 1, sun: 2, linkMode: 1,
  channels: [
    ch(81.5, 80.25, 81.5, 1, 0), ch(3.875, 3.75, 3.875, 1, 0), ch(0.5, 0.25, 0.5, 1, 0), ch(27.5, 25, 27.5, 1, 0),
    ch(null, 2.5, 2.5, 2, 1, 0, 0), ch(null, 1.5, 1.5, 2, 1, 0, 0),
  ],
  imageCount: 1, lastImageId: 7, captureState: 2, recorderDepth: 0, bootCount: 3, ...extra,
} as Packet);

const cmd = (name: string, c: Partial<Command> & { commandId: number; opcode: number }, seq: number): [string, Packet] =>
  [name, { kind: 'command', seq, utcMs: T0, ...c }];

const valid: [string, Packet][] = [
  cmd('cmd-ping', { commandId: 1, opcode: OPCODE.PING }, 0),
  cmd('cmd-set-mode-nominal', { commandId: 2, opcode: OPCODE.SET_MODE, mode: 1 }, 1),
  cmd('cmd-set-mode-safe', { commandId: 3, opcode: OPCODE.SET_MODE, mode: 0 }, 2),
  cmd('cmd-capture', { commandId: 4, opcode: OPCODE.CAPTURE }, 3),
  cmd('cmd-list-images', { commandId: 5, opcode: OPCODE.LIST_IMAGES }, 4),
  cmd('cmd-get-image', { commandId: 6, opcode: OPCODE.GET_IMAGE, imageId: 7 }, 5),
  cmd('cmd-get-image-ranges', { commandId: 9, opcode: OPCODE.GET_IMAGE, imageId: 7, imageRanges: [[1, 2], [40, 1]] }, 8),
  cmd('cmd-set-override', { commandId: 7, opcode: OPCODE.SET_OVERRIDE, channel: 0, value: 12.5, durationS: 120 }, 6),
  cmd('cmd-clear-override', { commandId: 8, opcode: OPCODE.CLEAR_OVERRIDE, channel: 0 }, 7),
  ['hk-live', hk(10, false, T0 + 1000)],
  ['hk-playback', hk(11, true, T0 + 2000, { contact: 0, sun: 0, missionElapsedS: 450, recorderDepth: 12 } as Partial<Packet>)],
  ['hk-no-sample', hk(12, false, T0 + 3000, {
    channels: [
      ch(null, 80, 80, 2, 2), ch(null, 3.75, 3.75, 2, 2), ch(null, null, null, 0, 0, 2, 0),
      ch(null, null, null, 0, 0, 2, 0), ch(null, 2.5, 2.5, 2, 1), ch(null, 1.5, 1.5, 2, 3, 1, 6000),
    ],
  } as Partial<Packet>)],
  ['hk-seq-16383', hk(16383, false, T0 + 4000)],
  ['hk-seq-0-after-wrap', hk(0, false, T0 + 5000)],
  ['att-physical', { kind: 'attitude', seq: 20, utcMs: T0 + 1200, playback: false, q: [0, 0, 0.7071067690849304, 0.7071067690849304], source: 1, quality: 0, sampleAgeMs: 40 }],
  ['att-simulated', { kind: 'attitude', seq: 21, utcMs: T0 + 1400, playback: false, q: [0, 0, 0, 1], source: 2, quality: 0, sampleAgeMs: 0 }],
  ['ver-accepted', { kind: 'verification', seq: 30, utcMs: T0 + 10, playback: false, commandId: 2, stage: 1, reason: 0, payload: { type: 'none' } }],
  ['ver-completed-set-mode', { kind: 'verification', seq: 31, utcMs: T0 + 20, playback: false, commandId: 2, stage: 2, reason: 0, payload: { type: 'none' } }],
  ['ver-rejected-no-contact', { kind: 'verification', seq: 32, utcMs: T0 + 30, playback: false, commandId: 4, stage: 3, reason: 4, payload: { type: 'none' } }],
  ['ver-rejected-wrong-mode', { kind: 'verification', seq: 33, utcMs: T0 + 40, playback: false, commandId: 4, stage: 3, reason: 3, payload: { type: 'none' } }],
  ['ver-completed-capture', { kind: 'verification', seq: 34, utcMs: T0 + 50, playback: false, commandId: 4, stage: 2, reason: 0, payload: { type: 'capture', imageId: 7 } }],
  ['ver-completed-list-images', { kind: 'verification', seq: 35, utcMs: T0 + 60, playback: false, commandId: 5, stage: 2, reason: 0,
    payload: { type: 'list', images: [
      { imageId: 7, length: 3000, crc32: 0xdeadbeef, capturedUtcMs: T0 + 600000 },
      { imageId: 8, length: 4096, crc32: 0x01020304, capturedUtcMs: T0 + 700000 }] } }],
  ['ver-completed-list-images-empty', { kind: 'verification', seq: 36, utcMs: T0 + 70, playback: false, commandId: 5, stage: 2, reason: 0, payload: { type: 'list', images: [] } }],
  ['ver-completed-get-image', { kind: 'verification', seq: 37, utcMs: T0 + 80, playback: false, commandId: 6, stage: 2, reason: 0, payload: { type: 'getImage', imageId: 7, chunkCount: 2 } }],
  ['ver-duplicate-replay', { kind: 'verification', seq: 38, utcMs: T0 + 90, playback: false, commandId: 2, stage: 2, reason: 5, payload: { type: 'none' } }],
  ['img-chunk-0', { kind: 'imageChunk', seq: 40, utcMs: T0 + 100, playback: false, imageId: 7, chunkIndex: 0, chunkCount: 2, totalLength: 8, crc32: IMG_CRC, dataHex: 'ffd8ffe0' }],
  ['img-chunk-1', { kind: 'imageChunk', seq: 41, utcMs: T0 + 110, playback: false, imageId: 7, chunkIndex: 1, chunkCount: 2, totalLength: 8, crc32: IMG_CRC, dataHex: '00104a46' }],
];

const ping = toHex(encode(valid[0][1]));
if (ping !== '1805c000000c000001a28b9928000000000101') throw new Error('PING fixture differs from PROTOCOL.md: ' + ping);

const out: { name: string; hex: string; decoded: unknown }[] = valid.map(([name, p]) => ({ name, hex: toHex(encode(p)), decoded: decode(encode(p)) }));
const hkBytes = encode(hk(50, false, T0));
const bad = (name: string, bytes: Uint8Array, error: string) => out.push({ name, hex: toHex(bytes), decoded: { error } });

bad('invalid-truncated-header', hkBytes.slice(0, 5), 'truncated');
bad('invalid-truncated-body', hkBytes.slice(0, hkBytes.length - 10), 'bad-length');
{ const b = hkBytes.slice(); b[5] = (b[5] + 3) & 0xff; bad('invalid-length-field', b, 'bad-length'); }
{ const b = hkBytes.slice(); b[0] |= 0x20; bad('invalid-version-1', b, 'bad-version'); }
{ const b = hkBytes.slice(); b[0] &= ~0x08; bad('invalid-no-secondary-header', b, 'no-secondary-header'); }
{ const b = hkBytes.slice(); b[0] = (b[0] & 0xf8) | 0; b[1] = 0x2a; bad('invalid-unknown-apid-42', b, 'unknown-apid'); }
{
  // consistent length field but the data field is shorter than the housekeeping layout
  const b = hkBytes.slice(0, 6 + 20); b[4] = 0; b[5] = 19; bad('invalid-short-application-data', b, 'short-data');
}
bad('invalid-empty', new Uint8Array(0), 'truncated');

// APID 2 entries come last so every earlier fixture keeps its position and bytes.
const sens = (seq: number, playback: boolean, utcMs: number, extra: Partial<Packet> = {}): Packet => ({
  kind: 'sensors', seq, utcMs, playback, lightLux: 12000.5, pressureHpa: 1013.25, proximityCm: 5,
  accel: [0.25, -0.5, 9.75], gyro: [0.0625, -0.03125, 0.125], mag: [22.5, 4.25, -42],
  source: 1, sampleAgeMs: 180, ...extra,
} as Packet);
for (const [name, p] of [
  ['sens-physical', sens(60, false, T0 + 1000)],
  ['sens-simulated', sens(61, false, T0 + 2000, { source: 2, sampleAgeMs: 0, lightLux: 0.5 } as Partial<Packet>)],
  ['sens-playback', sens(62, true, T0 + 3000)],
  ['sens-no-sample', sens(63, false, T0 + 4000, {
    lightLux: null, pressureHpa: null, proximityCm: null,
    accel: [null, null, null], gyro: [null, null, null], mag: [null, null, null], sampleAgeMs: 0,
  } as Partial<Packet>)],
  ['sens-seq-16383', sens(16383, false, T0 + 5000)],
] as [string, Packet][]) out.push({ name, hex: toHex(encode(p)), decoded: decode(encode(p)) });
{
  const sb = encode(sens(64, false, T0));
  const b = sb.slice(0, sb.length - 8); b[4] = ((b.length - 7) >> 8) & 0xff; b[5] = (b.length - 7) & 0xff;
  bad('invalid-short-sensors', b, 'short-data');
}

// Protocol 2 housekeeping: the 7th channel is SUN_ILLUM (simulated sunlight). The hk-* entries above stay 6-channel
// (protocol 1) so old logs keep decoding. Appended last so every earlier fixture keeps its position and bytes.
const hk7 = (seq: number, utcMs: number, sun: number, gen: number, sunCh: ChannelSample, extra: Partial<Packet> = {}): Packet => {
  const base = hk(seq, false, utcMs, { sun } as Partial<Packet>) as Extract<Packet, { kind: 'housekeeping' }>;
  const channels = base.channels.slice(); channels[4] = ch(null, gen, gen, 2, 1, 0, 0);
  return { ...base, channels: [...channels, sunCh], ...extra } as Packet;
};
for (const [name, p] of [
  ['hk-sun-sunlit', hk7(70, T0 + 6000, 2, 2.5, ch(3, 128000, 128000, 2, 1, 0, 0))],
  ['hk-sun-eclipse', hk7(71, T0 + 7000, 0, 0, ch(3, 0, 0, 2, 1, 0, 0))],
  ['hk-sun-override', hk7(72, T0 + 8000, 2, 2.5, ch(3, 128000, 5000, 2, 3, 0, 0))],
  ['hk-sun-no-phone-light', hk7(73, T0 + 9000, 2, 2.5, ch(null, 128000, 128000, 2, 1, 0, 0))],
] as [string, Packet][]) out.push({ name, hex: toHex(encode(p)), decoded: decode(encode(p)) });


// APID 10 GPS and opcode 8 SET_GPS (added without a version change). Appended last. All coordinates are fake test values.
const gps = (seq: number, utcMs: number, extra: Partial<Packet> = {}): Packet => ({
  kind: 'gps', seq, utcMs, playback: false, simLatDeg: 10.5, simLonDeg: -170.25, simAltKm: 510.5, simSpeedKmS: 7.5,
  receiverState: 4, realSent: false, receiverEnabled: true, satsInView: 12, satsUsed: 8, meanCn0DbHz: 33.5, hAccM: 5, fixAgeS: 0.5,
  realLatDeg: null, realLonDeg: null, realAltM: null, ...extra,
} as Packet);
for (const [name, p] of [
  ['gps-sim-only', gps(80, T0 + 10000)],
  ['gps-real-sent', gps(81, T0 + 11000, { realSent: true, realLatDeg: 1.25, realLonDeg: 2.5, realAltM: 30 } as Partial<Packet>)],
  ['gps-no-fix', gps(82, T0 + 12000, { receiverState: 2, satsInView: 5, satsUsed: 0, hAccM: null, fixAgeS: null, realSent: true } as Partial<Packet>)],
  ['gps-permission-denied', gps(83, T0 + 13000, { receiverState: 1, satsInView: 0, satsUsed: 0, meanCn0DbHz: null, hAccM: null, fixAgeS: null } as Partial<Packet>)],
  ['gps-off-no-sim', gps(84, T0 + 14000, { receiverState: 0, receiverEnabled: false, simLatDeg: null, simLonDeg: null, simAltKm: null, simSpeedKmS: null,
    satsInView: 0, satsUsed: 0, meanCn0DbHz: null, hAccM: null, fixAgeS: null } as Partial<Packet>)],
  ['gps-net-position', gps(87, T0 + 16000, { netState: 2, netAccM: 25, netAgeS: 7, netLatDeg: null, netLonDeg: null, netAltM: null } as Partial<Packet>)],
  ['gps-net-position-real', gps(88, T0 + 17000, { realSent: true, realLatDeg: 1.25, realLonDeg: 2.5, realAltM: 30, netState: 2, netAccM: 25, netAgeS: 7, netLatDeg: 0.5, netLonDeg: 0.75, netAltM: 12 } as Partial<Packet>)],
  ['gps-net-no-position', gps(89, T0 + 18000, { receiverState: 2, satsInView: 5, satsUsed: 0, hAccM: null, fixAgeS: null, netState: 1, netAccM: null, netAgeS: null, netLatDeg: null, netLonDeg: null, netAltM: null } as Partial<Packet>)],
  ['gps-playback', gps(85, T0 + 15000, { playback: true } as Partial<Packet>)],
  cmd('cmd-set-gps-off', { commandId: 9, opcode: OPCODE.SET_GPS, gpsReceiver: false, gpsReal: false }, 8),
  cmd('cmd-set-gps-real', { commandId: 10, opcode: OPCODE.SET_GPS, gpsReceiver: true, gpsReal: true }, 9),
] as [string, Packet][]) out.push({ name, hex: toHex(encode(p)), decoded: decode(encode(p)) });
{
  const gb = encode(gps(86, T0));
  const b = gb.slice(0, gb.length - 8); b[4] = ((b.length - 7) >> 8) & 0xff; b[5] = (b.length - 7) & 0xff;
  bad('invalid-short-gps', b, 'short-data');
}

// Per-field sensor sources, a modeled GPS receiver and APID 11 (added without a version change). Appended last.
const craft = (seq: number, utcMs: number, extra: Partial<Packet> = {}): Packet => ({
  kind: 'craftStatus', seq, utcMs, playback: false, wheelRpm: [1200.5, -300.25, 0], dipoleAm2: [0.125, 0, -0.0625],
  panelW: [2.5, 0, 0.75, 0, 0, 1.25], source: 2, ...extra,
} as Packet);
for (const [name, p] of [
  ['sens-mixed-sources', sens(90, false, T0 + 19000, { source: 2, pressureHpa: null, proximityCm: null, fieldSources: [2, 0, 0, 1, 1, 2] } as Partial<Packet>)],
  ['sens-field-sources-simulated', sens(91, true, T0 + 20000, { source: 2, sampleAgeMs: 0, fieldSources: [2, 2, 0, 2, 2, 2] } as Partial<Packet>)],
  ['gps-receiver-simulated', gps(92, T0 + 21000, { receiverSimulated: true } as Partial<Packet>)],
  ['craft-status', craft(93, T0 + 22000)],
  ['craft-status-playback', craft(94, T0 + 23000, { playback: true } as Partial<Packet>)],
] as [string, Packet][]) out.push({ name, hex: toHex(encode(p)), decoded: decode(encode(p)) });
{
  const cb = encode(craft(95, T0));
  const b = cb.slice(0, cb.length - 8); b[4] = ((b.length - 7) >> 8) & 0xff; b[5] = (b.length - 7) & 0xff;
  bad('invalid-short-craft', b, 'short-data');
}

// The control block of APID 11 and the low battery reason (added without a version change). Appended last.
for (const [name, p] of [
  ['craft-control-pointing', craft(96, T0 + 24000, { control: { mode: 2, modeReason: 1, sunAngleDeg: 0.75 } } as Partial<Packet>)],
  ['craft-control-low-battery', craft(97, T0 + 25000, { control: { mode: 1, modeReason: 2, sunAngleDeg: null } } as Partial<Packet>)],
] as [string, Packet][]) out.push({ name, hex: toHex(encode(p)), decoded: decode(encode(p)) });

// The thermal block of APID 11 and opcode 9 SET_FAULT (added without a version change). Appended last.
for (const [name, p] of [
  ['craft-thermal', craft(98, T0 + 26000, { control: { mode: 2, modeReason: 1, sunAngleDeg: 0.75 }, thermal: { tempC: [40.5, -6.25, 32, 3.5, 11, 12, 20.75], heaterOn: true } } as Partial<Packet>)],
  cmd('cmd-set-fault-on', { commandId: 11, opcode: OPCODE.SET_FAULT, fault: 2, active: true }, 10),
  cmd('cmd-set-fault-off', { commandId: 12, opcode: OPCODE.SET_FAULT, fault: 2, active: false }, 11),
] as [string, Packet][]) out.push({ name, hex: toHex(encode(p)), decoded: decode(encode(p)) });

// The pointing block of APID 11 and opcode 10 SET_POINTING (added without a version change). Appended last.
for (const [name, p] of [
  ['craft-pointing', craft(99, T0 + 27000, { control: { mode: 4, modeReason: 1, sunAngleDeg: 120.5 }, thermal: { tempC: [40.5, -6.25, 32, 3.5, 11, 12, 20.75], heaterOn: false }, pointing: { target: 2, nadirAngleDeg: 1.25 } } as Partial<Packet>)],
  cmd('cmd-set-pointing-off', { commandId: 13, opcode: OPCODE.SET_POINTING, pointing: 0 }, 12),
  cmd('cmd-set-pointing-sun', { commandId: 14, opcode: OPCODE.SET_POINTING, pointing: 1 }, 13),
  cmd('cmd-set-pointing-nadir', { commandId: 15, opcode: OPCODE.SET_POINTING, pointing: 2 }, 14),
] as [string, Packet][]) out.push({ name, hex: toHex(encode(p)), decoded: decode(encode(p)) });

// The equipment block of APID 11 and opcode 11 SET_EQUIPMENT (added without a version change). Appended last.
const beforeEquipment = { control: { mode: 2, modeReason: 1, sunAngleDeg: 0.75 }, thermal: { tempC: [40.5, -6.25, 32, 3.5, 11, 12, 20.75], heaterOn: true }, pointing: { target: 1, nadirAngleDeg: 88.5 } };
for (const [name, p] of [
  ['craft-equipment', craft(100, T0 + 28000, { ...beforeEquipment, equipment: [1, 1, 1, 1] } as Partial<Packet>)],
  ['craft-equipment-not-fitted', craft(101, T0 + 29000, { ...beforeEquipment, equipment: [2, 255, 0, 255] } as Partial<Packet>)],
  cmd('cmd-set-equipment-heater-off', { commandId: 16, opcode: OPCODE.SET_EQUIPMENT, item: 1, setting: 2 }, 15),
  cmd('cmd-set-equipment-gyro-spare', { commandId: 17, opcode: OPCODE.SET_EQUIPMENT, item: 2, setting: 1 }, 16),
  cmd('cmd-set-equipment-rate-low', { commandId: 18, opcode: OPCODE.SET_EQUIPMENT, item: 3, setting: 1 }, 17),
  cmd('cmd-set-equipment-cover-closed', { commandId: 19, opcode: OPCODE.SET_EQUIPMENT, item: 4, setting: 1 }, 18),
] as [string, Packet][]) out.push({ name, hex: toHex(encode(p)), decoded: decode(encode(p)) });

// APID 12, a reply of link security: the usual secondary header, then the PDU. It comes only out of protected frames, so the
// mission codec refuses it and the space link of the server reads it.
{
  const pdu = encodeEp({ kind: 'ping-reply' }), clock = fromHex(toHex(encode(craft(0, T0 + 30000, {} as Partial<Packet>))).slice(12, 30));
  const hex = toHex(encodeSpacePacket({ type: 0, secondaryHeader: true, apid: 12, sequenceFlags: 3, sequenceCount: 102, data: Uint8Array.of(...clock, ...pdu) }));
  out.push({ name: 'link-security-ping-reply', hex, decoded: { kind: 'linkSecurityReply', seq: 102, utcMs: T0 + 30000, playback: false, pduHex: toHex(pdu) } });
}

// The third downlink rate (added without a version change). Appended last.
{
  const [name, p] = cmd('cmd-set-equipment-rate-relay', { commandId: 20, opcode: OPCODE.SET_EQUIPMENT, item: 3, setting: 2 }, 19);
  out.push({ name, hex: toHex(encode(p)), decoded: decode(encode(p)) });
}

const file = fileURLToPath(new URL('../../../missions/klsat/protocol/fixtures.json', import.meta.url));
writeFileSync(file, JSON.stringify(out, null, 1) + '\n');
console.log(`wrote ${out.length} fixtures`);
