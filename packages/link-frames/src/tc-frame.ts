// TC transfer frame, 232.0-B-4 sections 4.1, 4.4.9 and 6.3.
import { concat, copy } from './bytes';
import { appendCrc16, checkCrc16 } from './crc';
import { fail, int } from './errors';
import type { SecurityLengths } from './tm-frame';

export const TC_PRIMARY_HEADER_LENGTH = 5;
export const TC_MAX_FRAME_LENGTH = 1024;

export interface SegmentHeader {
  /** 1 first, 0 continuing, 2 last, 3 unsegmented (table 4-2). */
  sequenceFlags: number;
  mapId: number;
}

export interface TcFrameFields {
  bypass: boolean;
  controlCommand: boolean;
  scid: number;
  vcid: number;
  /** N(S). COP sets 0 for Type-B frames. */
  sequenceNumber: number;
  segmentHeader?: SegmentHeader | undefined;
  securityHeader?: Uint8Array | undefined;
  data: Uint8Array;
  securityTrailer?: Uint8Array | undefined;
}

export interface TcFrame extends TcFrameFields {
  securityHeader: Uint8Array;
  securityTrailer: Uint8Array;
  /** Octets of the frame; anything after them was fill. */
  length: number;
}

export interface TcManaged {
  fecf: boolean;
  /** Expected spacecraft; any when absent. */
  scid?: number;
  /** Presence of the segment header, for all channels or by channel. */
  segmentHeader: boolean | ((vcid: number) => boolean);
  /** Security field lengths by channel and MAP. Undefined: no SDLS there. */
  security?: (vcid: number, mapId: number | undefined) => SecurityLengths | undefined;
}

export function encodeTcFrame(f: TcFrameFields, options: { fecf: boolean }): Uint8Array {
  int(f.scid, 'spacecraft ID', 1023);
  int(f.vcid, 'virtual channel', 63);
  int(f.sequenceNumber, 'frame sequence number', 255);
  if (f.controlCommand && !f.bypass) fail('field', 'control commands need the bypass flag (table 4-1)');
  // 4.1.3.2.2.1.3, 6.3.4.1 and 6.3.6.1.
  if (f.controlCommand && (f.segmentHeader || f.securityHeader?.length || f.securityTrailer?.length)) fail('field', 'a control command frame has no segment or security fields');
  if (!f.data.length) fail('length', 'empty data field');
  const segment = f.segmentHeader
    ? Uint8Array.of((int(f.segmentHeader.sequenceFlags, 'sequence flags', 3) << 6) | int(f.segmentHeader.mapId, 'MAP ID', 63))
    : new Uint8Array(0);
  const body = concat([segment, f.securityHeader ?? new Uint8Array(0), f.data, f.securityTrailer ?? new Uint8Array(0)]);
  const length = TC_PRIMARY_HEADER_LENGTH + body.length + (options.fecf ? 2 : 0);
  if (length > TC_MAX_FRAME_LENGTH) fail('length', `frame of ${length} octets, more than 1024`);
  const count = length - 1;
  const frame = concat([
    Uint8Array.of((f.bypass ? 0x20 : 0) | (f.controlCommand ? 0x10 : 0) | (f.scid >> 8), f.scid & 0xff, (f.vcid << 2) | (count >> 8), count & 0xff, f.sequenceNumber),
    body,
  ]);
  return options.fecf ? appendCrc16(frame) : frame;
}

/**
 * The frame at the start of `bytes`. The frame length field says where it ends, so fill from the
 * channel coding is dropped (4.4.9.2.6). Then the validation checks of 4.4.9.3, in the book's order.
 */
export function decodeTcFrame(bytes: Uint8Array, managed: TcManaged): TcFrame {
  if (bytes.length < TC_PRIMARY_HEADER_LENGTH) fail('truncated', 'shorter than a TC frame header');
  const length = (((bytes[2]! & 3) << 8) | bytes[3]!) + 1;
  // 4.4.9.2.5: fewer octets than the header says.
  if (length > bytes.length) fail('truncated', `frame says ${length} octets, has ${bytes.length}`);
  const b = bytes.subarray(0, length);
  if (b[0]! >> 6 !== 0) fail('version', 'transfer frame version number');
  const scid = ((b[0]! & 3) << 8) | b[1]!;
  if (managed.scid !== undefined && scid !== managed.scid) fail('scid', 'another spacecraft');
  const bypass = !!(b[0]! & 0x20);
  const controlCommand = !!(b[0]! & 0x10);
  if (b[0]! & 0x0c) fail('field', 'reserved spare bits set');
  if (controlCommand && !bypass) fail('field', 'reserved flag combination');
  const vcid = b[2]! >> 2;
  const end = length - (managed.fecf ? 2 : 0);
  if (end <= TC_PRIMARY_HEADER_LENGTH) fail('length', 'frame length leaves no data field');
  if (managed.fecf && !checkCrc16(b)) fail('crc', 'frame error control field does not match');
  let at = TC_PRIMARY_HEADER_LENGTH;
  let segmentHeader: SegmentHeader | undefined;
  const segmented = typeof managed.segmentHeader === 'function' ? managed.segmentHeader(vcid) : managed.segmentHeader;
  if (segmented && !controlCommand) {
    segmentHeader = { sequenceFlags: b[at]! >> 6, mapId: b[at]! & 0x3f };
    at++;
  }
  const s = controlCommand ? undefined : managed.security?.(vcid, segmentHeader?.mapId);
  const dataStart = at + (s?.headerLength ?? 0);
  const dataEnd = end - (s?.trailerLength ?? 0);
  if (dataEnd <= dataStart) fail('length', 'frame length leaves no data field');
  return {
    bypass, controlCommand, scid, vcid, sequenceNumber: b[4]!, segmentHeader,
    securityHeader: copy(b, at, dataStart), data: copy(b, dataStart, dataEnd), securityTrailer: copy(b, dataEnd, end), length,
  };
}

export type ControlCommand = { type: 'unlock' } | { type: 'setVr'; vr: number };

/** 4.1.3.3. */
export function encodeControlCommand(c: ControlCommand): Uint8Array {
  return c.type === 'unlock' ? Uint8Array.of(0) : Uint8Array.of(0x82, 0, int(c.vr, 'V(R)', 255));
}

/** Null for the reserved bit combinations, which FARM-1 discards. */
export function decodeControlCommand(data: Uint8Array): ControlCommand | null {
  if (data.length === 1 && data[0] === 0) return { type: 'unlock' };
  if (data.length === 3 && data[0] === 0x82 && data[1] === 0) return { type: 'setVr', vr: data[2]! };
  return null;
}

/** A Type-BC frame. Its sequence number is zero (4.1.2.8, note 3). */
export function encodeControlFrame(command: ControlCommand, to: { scid: number; vcid: number }, options: { fecf: boolean }): Uint8Array {
  return encodeTcFrame({ bypass: true, controlCommand: true, scid: to.scid, vcid: to.vcid, sequenceNumber: 0, data: encodeControlCommand(command) }, options);
}
