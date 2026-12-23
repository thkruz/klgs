// TM transfer frame, 132.0-B-3 sections 4.1 and 6.3.
import { concat, copy } from './bytes';
import { appendCrc16, checkCrc16 } from './crc';
import { fail, int } from './errors';
import { FHP_ONLY_IDLE_DATA } from './space-packet';

export const TM_PRIMARY_HEADER_LENGTH = 6;

export interface SecurityLengths {
  headerLength: number;
  trailerLength: number;
}

export interface TmFrameFields {
  scid: number;
  vcid: number;
  mcCount: number;
  vcCount: number;
  /** Secondary header data field, 1 to 63 octets (4.1.3). */
  secondaryHeader?: Uint8Array | undefined;
  /** True for a VCA_SDU; packets and idle data have false. */
  syncFlag?: boolean;
  firstHeaderPointer: number;
  securityHeader?: Uint8Array | undefined;
  data: Uint8Array;
  securityTrailer?: Uint8Array | undefined;
  ocf?: Uint8Array | undefined;
}

export interface TmFrame extends Required<Pick<TmFrameFields, 'scid' | 'vcid' | 'mcCount' | 'vcCount' | 'syncFlag' | 'firstHeaderPointer' | 'securityHeader' | 'data' | 'securityTrailer'>> {
  secondaryHeader: Uint8Array | undefined;
  ocf: Uint8Array | undefined;
  packetOrderFlag: number;
  segmentLengthId: number;
}

export interface TmManaged {
  /** Presence of the frame error control field. */
  fecf: boolean;
  /** The fixed frame length of the physical channel; checked when given. */
  frameLength?: number;
  /** Security header and trailer lengths by virtual channel (section 6). No entry: no SDLS. */
  security?: Readonly<Partial<Record<number, SecurityLengths>>>;
}

export function encodeTmFrame(f: TmFrameFields, options: { fecf: boolean }): Uint8Array {
  int(f.scid, 'spacecraft ID', 1023);
  int(f.vcid, 'virtual channel', 7);
  int(f.mcCount, 'master channel count', 255);
  int(f.vcCount, 'virtual channel count', 255);
  int(f.firstHeaderPointer, 'first header pointer', 0x7ff);
  if (!f.data.length) fail('length', 'empty data field');
  if (!f.syncFlag && f.firstHeaderPointer < FHP_ONLY_IDLE_DATA && f.firstHeaderPointer >= f.data.length) fail('field', 'first header pointer past the data field');
  if (f.ocf && f.ocf.length !== 4) fail('length', 'the operational control field has 4 octets');
  let secondary = new Uint8Array(0);
  if (f.secondaryHeader) {
    int(f.secondaryHeader.length, 'secondary header data length', 63, 1);
    // Version 00, then total length minus one, which is the data field length.
    secondary = new Uint8Array([f.secondaryHeader.length, ...f.secondaryHeader]);
  }
  const id = (f.scid << 4) | (f.vcid << 1) | (f.ocf ? 1 : 0);
  // Packet order 0 and segment length identifier 11 when the sync flag is 0.
  const status = (f.secondaryHeader ? 0x8000 : 0) | (f.syncFlag ? 0x4000 : 0) | 0x1800 | f.firstHeaderPointer;
  const frame = concat([
    Uint8Array.of(id >> 8, id & 0xff, f.mcCount, f.vcCount, status >> 8, status & 0xff),
    secondary, f.securityHeader ?? new Uint8Array(0), f.data, f.securityTrailer ?? new Uint8Array(0), f.ocf ?? new Uint8Array(0),
  ]);
  return options.fecf ? appendCrc16(frame) : frame;
}

export function decodeTmFrame(b: Uint8Array, managed: TmManaged): TmFrame {
  if (managed.frameLength !== undefined && b.length !== managed.frameLength) fail(b.length < managed.frameLength ? 'truncated' : 'length', `frame of ${b.length} octets, not ${managed.frameLength}`);
  if (b.length < TM_PRIMARY_HEADER_LENGTH + (managed.fecf ? 2 : 0)) fail('truncated', 'shorter than a TM frame');
  if (managed.fecf && !checkCrc16(b)) fail('crc', 'frame error control field does not match');
  if (b[0]! >> 6 !== 0) fail('version', 'transfer frame version number');
  const id = (b[0]! << 8) | b[1]!;
  const status = (b[4]! << 8) | b[5]!;
  const vcid = (id >> 1) & 7;
  const syncFlag = !!(status & 0x4000);
  const packetOrderFlag = (status >> 13) & 1;
  const segmentLengthId = (status >> 11) & 3;
  if (!syncFlag && (packetOrderFlag !== 0 || segmentLengthId !== 3)) fail('field', 'packet order flag or segment length identifier');
  let at = TM_PRIMARY_HEADER_LENGTH;
  let secondaryHeader: Uint8Array | undefined;
  if (status & 0x8000) {
    if (at >= b.length) fail('truncated', 'secondary header missing');
    if (b[at]! >> 6 !== 0) fail('version', 'secondary header version number');
    const total = (b[at]! & 0x3f) + 1;
    if (total < 2 || at + total > b.length) fail('length', 'secondary header length');
    secondaryHeader = copy(b, at + 1, at + total);
    at += total;
  }
  const security = managed.security?.[vcid] ?? { headerLength: 0, trailerLength: 0 };
  let end = b.length - (managed.fecf ? 2 : 0);
  let ocf: Uint8Array | undefined;
  if (id & 1) {
    ocf = copy(b, end - 4, end);
    end -= 4;
  }
  const dataStart = at + security.headerLength;
  const dataEnd = end - security.trailerLength;
  if (dataEnd <= dataStart) fail('truncated', 'no room for a data field');
  const firstHeaderPointer = status & 0x7ff;
  return {
    scid: (id >> 4) & 0x3ff, vcid, mcCount: b[2]!, vcCount: b[3]!, syncFlag, packetOrderFlag, segmentLengthId, firstHeaderPointer,
    secondaryHeader, ocf,
    securityHeader: copy(b, at, dataStart), data: copy(b, dataStart, dataEnd), securityTrailer: copy(b, dataEnd, end),
  };
}
