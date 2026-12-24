import { APID, CodecError, OPCODE } from './types';
import type {
  Attitude, ChannelSample, Command, CraftStatus, Gps, Housekeeping, ImageChunk, ImageListEntry, Packet, Sensors, Vec3, Verification, VerificationPayload,
} from './types';

export * from './types';
export { crc32 } from '@klgs/mission/crc32';

/** Protocol 1 housekeeping carried 6 channels; protocol 2 adds SUN_ILLUM as the 7th. Both decode; the encoder writes as many as the packet holds. */
const CHANNELS_V1 = 6;
const CHANNELS = 7;
const CHANNEL_BYTES = 19;
const TM_SEC = 9;
const TC_SEC = 8;
/** Housekeeping without its channels: the 8 bytes before them and the 8 after them. */
const HK_REST = 1 + 4 + 1 + 1 + 1 + 1 + 2 + 1 + 2 + 2;
const hkBody = (channels: number) => HK_REST + channels * CHANNEL_BYTES;
const SENS_BODY = 12 * 4 + 1 + 4;
/** Trailing source codes of APID 2, one u8 per field. */
const SENS_SOURCES = 6;
const CRAFT_BODY = 12 * 4 + 1;
const CRAFT_CONTROL = 1 + 1 + 4;
const CRAFT_THERMAL = 7 * 4 + 1;
const CRAFT_POINTING = 1 + 4;
const CRAFT_EQUIPMENT = 4;
const ATT_BODY = 16 + 1 + 1 + 4;
const GPS_BODY = 4 * 4 + 4 + 6 * 4;
/** Trailing network position block of APID 10: u8 state, five f32. */
const GPS_NET = 1 + 5 * 4;
const CHUNK_HEAD = 2 + 2 + 2 + 4 + 4;
const LIST_ENTRY = 2 + 4 + 4 + 8;

const f = (v: number | null): number => (v === null ? NaN : v);
const n = (v: number): number | null => (Number.isNaN(v) ? null : v);

class Writer {
  private bytes: number[] = [];
  u8(v: number) { this.bytes.push(v & 0xff); }
  u16(v: number) { this.u8(v >>> 8); this.u8(v); }
  u32(v: number) { this.u16(Math.floor(v / 65536) & 0xffff); this.u16(v & 0xffff); }
  u64(v: number) { this.u32(Math.floor(v / 4294967296)); this.u32(v % 4294967296); }
  f32(v: number) {
    const b = new DataView(new ArrayBuffer(4));
    b.setFloat32(0, v, false);
    for (let i = 0; i < 4; i++) this.u8(b.getUint8(i));
  }
  raw(d: Uint8Array) { for (const x of d) this.bytes.push(x); }
  get length() { return this.bytes.length; }
  done(): Uint8Array { return Uint8Array.from(this.bytes); }
}

class Reader {
  private dv: DataView;
  pos = 0;
  constructor(private data: Uint8Array, start: number) {
    this.dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    this.pos = start;
  }
  get remaining() { return this.data.length - this.pos; }
  need(k: number) { if (this.remaining < k) throw new CodecError('short-data', `need ${k}, have ${this.remaining}`); }
  u8() { this.need(1); return this.dv.getUint8(this.pos++); }
  u16() { this.need(2); const v = this.dv.getUint16(this.pos, false); this.pos += 2; return v; }
  u32() { this.need(4); const v = this.dv.getUint32(this.pos, false); this.pos += 4; return v; }
  u64() { const hi = this.u32(); const lo = this.u32(); return hi * 4294967296 + lo; }
  f32() { this.need(4); const v = this.dv.getFloat32(this.pos, false); this.pos += 4; return v; }
  rest(): Uint8Array { const r = this.data.subarray(this.pos); this.pos = this.data.length; return r; }
}

export function toHex(d: Uint8Array): string {
  let s = '';
  for (const b of d) s += b.toString(16).padStart(2, '0');
  return s;
}
export function fromHex(h: string): Uint8Array {
  const clean = h.replace(/\s+/g, '');
  if (clean.length % 2) throw new Error('odd hex length');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function writeChannel(w: Writer, c: ChannelSample) {
  w.f32(f(c.physical)); w.f32(f(c.simulated)); w.f32(f(c.effective));
  w.u8(c.source); w.u8(c.policy); w.u8(c.quality); w.u32(c.sampleAgeMs);
}
function readChannel(r: Reader): ChannelSample {
  return {
    physical: n(r.f32()), simulated: n(r.f32()), effective: n(r.f32()),
    source: r.u8(), policy: r.u8(), quality: r.u8(), sampleAgeMs: r.u32(),
  };
}

export function verificationPayloadBytes(p: VerificationPayload): Uint8Array {
  const w = new Writer();
  switch (p.type) {
    case 'none': break;
    case 'capture': w.u16(p.imageId); break;
    case 'getImage': w.u16(p.imageId); w.u16(p.chunkCount); break;
    case 'getImageFile': w.u16(p.imageId); w.u16(0); w.u32(p.transaction); break;
    case 'list':
      w.u8(p.images.length);
      for (const e of p.images) { w.u16(e.imageId); w.u32(e.length); w.u32(e.crc32); w.u64(e.capturedUtcMs); }
      break;
  }
  return w.done();
}

/**
 * The verification payload carries no opcode, so it is told apart by length:
 * 0 none, 2 CAPTURE, 4 GET_IMAGE, 8 GET_IMAGE by CFDP, 1 + 18 n LIST_IMAGES.
 */
function readPayload(r: Reader): VerificationPayload {
  const len = r.remaining;
  if (len === 0) return { type: 'none' };
  if (len === 2) return { type: 'capture', imageId: r.u16() };
  if (len === 4) return { type: 'getImage', imageId: r.u16(), chunkCount: r.u16() };
  if (len === 8) {
    const imageId = r.u16(); r.u16();
    return { type: 'getImageFile', imageId, transaction: r.u32() };
  }
  const count = r.u8();
  if (r.remaining !== count * LIST_ENTRY) throw new CodecError('short-data', 'bad LIST_IMAGES payload length');
  const images: ImageListEntry[] = [];
  for (let i = 0; i < count; i++) {
    images.push({ imageId: r.u16(), length: r.u32(), crc32: r.u32(), capturedUtcMs: r.u64() });
  }
  return { type: 'list', images };
}

/** Whether the octets say APID 13. */
export const isFilePdu = (bytes: Uint8Array): boolean => bytes.length >= 6 && (((bytes[0] & 7) << 8) | bytes[1]) === APID.FILE_PDU;

/** A file packet (APID 13): one CFDP PDU, no secondary header, unsegmented. Type 0 goes down, type 1 up. */
export function encodeFilePdu(pdu: Uint8Array, seq: number, type: 0 | 1): Uint8Array {
  if (pdu.length < 1 || pdu.length > 65536) throw new Error('a file packet takes 1 to 65536 octets');
  const out = new Writer();
  out.u16((type << 12) | APID.FILE_PDU);
  out.u16(0xc000 | (seq & 0x3fff));
  out.u16(pdu.length - 1);
  out.raw(pdu);
  return out.done();
}

export function decodeFilePdu(bytes: Uint8Array): { type: 0 | 1; seq: number; pdu: Uint8Array } {
  if (bytes.length < 7) throw new CodecError('truncated', 'no PDU');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const w0 = dv.getUint16(0, false), w1 = dv.getUint16(2, false);
  if (w0 >>> 13 !== 0) throw new CodecError('bad-version', `version ${w0 >>> 13}`);
  if (!isFilePdu(bytes)) throw new CodecError('unknown-apid', `apid ${w0 & 0x7ff}`);
  if (w0 & 0x0800 || w1 >>> 14 !== 3) throw new CodecError('bad-value', 'a file packet has no secondary header and is not segmented');
  if (bytes.length !== 7 + dv.getUint16(4, false)) throw new CodecError('bad-length', 'length field');
  return { type: ((w0 >>> 12) & 1) as 0 | 1, seq: w1 & 0x3fff, pdu: bytes.subarray(6) };
}

export function encode(p: Packet): Uint8Array {
  const body = new Writer();
  let apid: number;
  let tc = 0;
  switch (p.kind) {
    case 'housekeeping': {
      apid = APID.HOUSEKEEPING;
      tm(body, p);
      body.u8(p.mode); body.u32(p.missionElapsedS); body.u8(p.contact); body.u8(p.sun); body.u8(p.linkMode);
      if (p.channels.length !== CHANNELS && p.channels.length !== CHANNELS_V1) throw new Error('housekeeping needs 6 or 7 channels');
      for (const c of p.channels) writeChannel(body, c);
      body.u8(p.imageCount); body.u16(p.lastImageId); body.u8(p.captureState);
      body.u16(p.recorderDepth); body.u16(p.bootCount);
      break;
    }
    case 'sensors': {
      apid = APID.SENSORS;
      tm(body, p);
      body.f32(f(p.lightLux)); body.f32(f(p.pressureHpa)); body.f32(f(p.proximityCm));
      for (const v of [...p.accel, ...p.gyro, ...p.mag]) body.f32(f(v));
      body.u8(p.source); body.u32(p.sampleAgeMs);
      if (p.fieldSources) {
        if (p.fieldSources.length !== SENS_SOURCES) throw new Error('sensors need 6 field sources');
        for (const s of p.fieldSources) body.u8(s);
      }
      break;
    }
    case 'craftStatus': {
      apid = APID.CRAFT_STATUS;
      tm(body, p);
      if (p.panelW.length !== 6) throw new Error('craft status needs 6 panels');
      for (const v of [...p.wheelRpm, ...p.dipoleAm2, ...p.panelW]) body.f32(f(v));
      body.u8(p.source);
      if (p.control) { body.u8(p.control.mode); body.u8(p.control.modeReason); body.f32(f(p.control.sunAngleDeg)); }
      if (p.thermal) {
        if (!p.control || p.thermal.tempC.length !== 7) throw new Error('a thermal block needs a control block and 7 temperatures');
        for (const v of p.thermal.tempC) body.f32(f(v));
        body.u8(p.thermal.heaterOn ? 1 : 0);
      }
      if (p.pointing) {
        if (!p.thermal) throw new Error('a pointing block needs a thermal block');
        body.u8(p.pointing.target); body.f32(f(p.pointing.nadirAngleDeg));
      }
      if (p.equipment) {
        if (!p.pointing || p.equipment.length !== CRAFT_EQUIPMENT) throw new Error('an equipment block needs a pointing block and 4 settings');
        for (const v of p.equipment) body.u8(v);
      }
      break;
    }
    case 'gps': {
      apid = APID.GPS;
      tm(body, p);
      body.f32(f(p.simLatDeg)); body.f32(f(p.simLonDeg)); body.f32(f(p.simAltKm)); body.f32(f(p.simSpeedKmS));
      body.u8(p.receiverState); body.u8((p.realSent ? 1 : 0) | (p.receiverEnabled ? 2 : 0) | (p.receiverSimulated ? 4 : 0));
      body.u8(p.satsInView); body.u8(p.satsUsed);
      body.f32(f(p.meanCn0DbHz)); body.f32(f(p.hAccM)); body.f32(f(p.fixAgeS));
      body.f32(f(p.realLatDeg)); body.f32(f(p.realLonDeg)); body.f32(f(p.realAltM));
      if (p.netState !== undefined) {
        body.u8(p.netState); body.f32(f(p.netAccM ?? null)); body.f32(f(p.netAgeS ?? null));
        body.f32(f(p.netLatDeg ?? null)); body.f32(f(p.netLonDeg ?? null)); body.f32(f(p.netAltM ?? null));
      }
      break;
    }
    case 'attitude': {
      apid = APID.ATTITUDE;
      tm(body, p);
      for (const q of p.q) body.f32(q);
      body.u8(p.source); body.u8(p.quality); body.u32(p.sampleAgeMs);
      break;
    }
    case 'imageChunk': {
      apid = APID.IMAGE_CHUNK;
      tm(body, p);
      body.u16(p.imageId); body.u16(p.chunkIndex); body.u16(p.chunkCount); body.u32(p.totalLength); body.u32(p.crc32);
      body.raw(fromHex(p.dataHex));
      break;
    }
    case 'verification': {
      apid = APID.VERIFICATION;
      tm(body, p);
      body.u32(p.commandId); body.u8(p.stage); body.u8(p.reason);
      body.raw(verificationPayloadBytes(p.payload));
      break;
    }
    case 'command': {
      apid = APID.COMMAND; tc = 1;
      body.u64(p.utcMs);
      body.u32(p.commandId); body.u8(p.opcode);
      switch (p.opcode) {
        case OPCODE.SET_MODE: body.u8(p.mode ?? 0); if (p.engineeringIntervalS !== undefined) body.u16(p.engineeringIntervalS); break;
        case OPCODE.GET_IMAGE: body.u16(p.imageId ?? 0); for (const [first, n] of p.imageRanges ?? []) { body.u16(first); body.u16(n); } break;
        case OPCODE.SET_OVERRIDE: body.u8(p.channel ?? 0); body.f32(p.value ?? 0); body.u16(p.durationS ?? 0); break;
        case OPCODE.CLEAR_OVERRIDE: body.u8(p.channel ?? 0); break;
        case OPCODE.SET_GPS: body.u8(p.gpsReceiver ? 1 : 0); body.u8(p.gpsReal ? 1 : 0); break;
        case OPCODE.SET_FAULT: body.u8(p.fault ?? 0); body.u8(p.active ? 1 : 0); break;
        case OPCODE.SET_POINTING: body.u8(p.pointing ?? 0); break;
        case OPCODE.SET_EQUIPMENT: body.u8(p.item ?? 0); body.u8(p.setting ?? 0); break;
        default: break;
      }
      break;
    }
  }
  const data = body.done();
  if (data.length > 65536) throw new Error('packet too large');
  const out = new Writer();
  out.u16(((0 << 13) | (tc << 12) | (1 << 11) | apid) & 0xffff);
  out.u16(0xc000 | (p.seq & 0x3fff));
  out.u16(data.length - 1);
  out.raw(data);
  return out.done();
}

function tm(w: Writer, p: { utcMs: number; playback: boolean }) {
  w.u64(p.utcMs);
  w.u8(p.playback ? 1 : 0);
}

export function decode(bytes: Uint8Array): Packet {
  if (bytes.length < 6) throw new CodecError('truncated', 'fewer than 6 bytes');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const w0 = dv.getUint16(0, false);
  const version = w0 >>> 13;
  const type = (w0 >>> 12) & 1;
  const sec = (w0 >>> 11) & 1;
  const apid = w0 & 0x7ff;
  const w1 = dv.getUint16(2, false);
  const seq = w1 & 0x3fff;
  const lenField = dv.getUint16(4, false);
  if (version !== 0) throw new CodecError('bad-version', `version ${version}`);
  if (sec !== 1) throw new CodecError('no-secondary-header');
  if (bytes.length !== 6 + lenField + 1) throw new CodecError('bad-length', `field ${lenField}, bytes ${bytes.length}`);
  const known = [APID.HOUSEKEEPING, APID.SENSORS, APID.ATTITUDE, APID.COMMAND, APID.IMAGE_CHUNK, APID.VERIFICATION, APID.GPS, APID.CRAFT_STATUS] as number[];
  if (!known.includes(apid)) throw new CodecError('unknown-apid', `apid ${apid}`);
  if ((apid === APID.COMMAND) !== (type === 1)) throw new CodecError('bad-value', 'packet type does not match APID');
  const r = new Reader(bytes, 6);
  if (apid === APID.COMMAND) return decodeCommand(r, seq);
  const utcMs = r.u64();
  const flags = r.u8();
  const playback = (flags & 1) === 1;
  switch (apid) {
    case APID.HOUSEKEEPING: {
      r.need(hkBody(CHANNELS_V1));
      const nch = r.remaining >= hkBody(CHANNELS) ? CHANNELS : CHANNELS_V1;
      const mode = r.u8(); const missionElapsedS = r.u32(); const contact = r.u8(); const sun = r.u8(); const linkMode = r.u8();
      const channels: ChannelSample[] = [];
      for (let i = 0; i < nch; i++) channels.push(readChannel(r));
      const hk: Housekeeping = {
        kind: 'housekeeping', seq, utcMs, playback, mode, missionElapsedS, contact, sun, linkMode, channels,
        imageCount: r.u8(), lastImageId: r.u16(), captureState: r.u8(), recorderDepth: r.u16(), bootCount: r.u16(),
      };
      return hk;
    }
    case APID.SENSORS: {
      r.need(SENS_BODY);
      const light = n(r.f32()); const press = n(r.f32()); const prox = n(r.f32());
      const v3 = (): Vec3 => [n(r.f32()), n(r.f32()), n(r.f32())];
      const s: Sensors = {
        kind: 'sensors', seq, utcMs, playback, lightLux: light, pressureHpa: press, proximityCm: prox,
        accel: v3(), gyro: v3(), mag: v3(), source: r.u8(), sampleAgeMs: r.u32(),
      };
      if (r.remaining >= SENS_SOURCES) s.fieldSources = Array.from({ length: SENS_SOURCES }, () => r.u8());
      return s;
    }
    case APID.CRAFT_STATUS: {
      r.need(CRAFT_BODY);
      const v3 = (): Vec3 => [n(r.f32()), n(r.f32()), n(r.f32())];
      const c: CraftStatus = {
        kind: 'craftStatus', seq, utcMs, playback, wheelRpm: v3(), dipoleAm2: v3(),
        panelW: Array.from({ length: 6 }, () => n(r.f32())), source: r.u8(),
      };
      if (r.remaining >= CRAFT_CONTROL) c.control = { mode: r.u8(), modeReason: r.u8(), sunAngleDeg: n(r.f32()) };
      if (r.remaining >= CRAFT_THERMAL) c.thermal = { tempC: Array.from({ length: 7 }, () => n(r.f32())), heaterOn: r.u8() !== 0 };
      if (r.remaining >= CRAFT_POINTING) c.pointing = { target: r.u8(), nadirAngleDeg: n(r.f32()) };
      if (r.remaining >= CRAFT_EQUIPMENT && c.pointing) c.equipment = Array.from({ length: CRAFT_EQUIPMENT }, () => r.u8());
      return c;
    }
    case APID.GPS: {
      r.need(GPS_BODY);
      const sim = [n(r.f32()), n(r.f32()), n(r.f32()), n(r.f32())];
      const receiverState = r.u8(); const fl = r.u8(); const satsInView = r.u8(); const satsUsed = r.u8();
      const g: Gps = {
        kind: 'gps', seq, utcMs, playback, simLatDeg: sim[0], simLonDeg: sim[1], simAltKm: sim[2], simSpeedKmS: sim[3],
        receiverState, realSent: (fl & 1) === 1, receiverEnabled: (fl & 2) === 2, satsInView, satsUsed,
        meanCn0DbHz: n(r.f32()), hAccM: n(r.f32()), fixAgeS: n(r.f32()),
        realLatDeg: n(r.f32()), realLonDeg: n(r.f32()), realAltM: n(r.f32()),
      };
      g.receiverSimulated = (fl & 4) !== 0;
      // Older flight sides end here; the block is optional.
      if (r.remaining >= GPS_NET) {
        g.netState = r.u8(); g.netAccM = n(r.f32()); g.netAgeS = n(r.f32());
        g.netLatDeg = n(r.f32()); g.netLonDeg = n(r.f32()); g.netAltM = n(r.f32());
      }
      return g;
    }
    case APID.ATTITUDE: {
      r.need(ATT_BODY);
      const q: [number, number, number, number] = [r.f32(), r.f32(), r.f32(), r.f32()];
      const a: Attitude = { kind: 'attitude', seq, utcMs, playback, q, source: r.u8(), quality: r.u8(), sampleAgeMs: r.u32() };
      return a;
    }
    case APID.IMAGE_CHUNK: {
      r.need(CHUNK_HEAD);
      const c: ImageChunk = {
        kind: 'imageChunk', seq, utcMs, playback, imageId: r.u16(), chunkIndex: r.u16(), chunkCount: r.u16(),
        totalLength: r.u32(), crc32: r.u32(), dataHex: toHex(r.rest()),
      };
      return c;
    }
    default: {
      r.need(6);
      const v: Verification = {
        kind: 'verification', seq, utcMs, playback, commandId: r.u32(), stage: r.u8(), reason: r.u8(), payload: readPayload(r),
      };
      return v;
    }
  }
}

function decodeCommand(r: Reader, seq: number): Command {
  const utcMs = r.u64();
  r.need(5);
  const c: Command = { kind: 'command', seq, utcMs, commandId: r.u32(), opcode: r.u8() };
  switch (c.opcode) {
    case OPCODE.PING: case OPCODE.CAPTURE: case OPCODE.LIST_IMAGES: break;
    case OPCODE.SET_MODE: c.mode = r.u8(); if (r.remaining >= 2) c.engineeringIntervalS = r.u16(); break;
    case OPCODE.GET_IMAGE: c.imageId = r.u16(); while (r.remaining >= 4) (c.imageRanges ??= []).push([r.u16(), r.u16()]); break;
    case OPCODE.SET_OVERRIDE: c.channel = r.u8(); c.value = r.f32(); c.durationS = r.u16(); break;
    case OPCODE.CLEAR_OVERRIDE: c.channel = r.u8(); break;
    case OPCODE.SET_GPS: c.gpsReceiver = r.u8() === 1; c.gpsReal = r.u8() === 1; break;
    case OPCODE.SET_FAULT: c.fault = r.u8(); c.active = r.u8() === 1; break;
    case OPCODE.SET_POINTING: c.pointing = r.u8(); break;
    case OPCODE.SET_EQUIPMENT: c.item = r.u8(); c.setting = r.u8(); break;
    default: break; // unknown opcode: the flight answers with reason 1
  }
  return c;
}

/** Per-APID, per-sender 14-bit sequence counter. */
export class SequenceCounter {
  private counts = new Map<number, number>();
  next(apid: number): number {
    const v = this.counts.get(apid) ?? 0;
    this.counts.set(apid, (v + 1) & 0x3fff);
    return v;
  }
}

/** Gap detector for received sequence counts, handling the 16383 -> 0 wrap. */
export function seqDelta(prev: number, cur: number): number {
  return (cur - prev + 16384) & 0x3fff;
}
