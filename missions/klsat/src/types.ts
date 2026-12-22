export const APID = { HOUSEKEEPING: 1, SENSORS: 2, ATTITUDE: 3, COMMAND: 5, IMAGE_CHUNK: 8, VERIFICATION: 9, GPS: 10 } as const;
export const OPCODE = {
  PING: 1, SET_MODE: 2, CAPTURE: 3, LIST_IMAGES: 4, GET_IMAGE: 5, SET_OVERRIDE: 6, CLEAR_OVERRIDE: 7, SET_GPS: 8,
} as const;
export type OpcodeName = keyof typeof OPCODE;
export const OPCODE_NAMES: Record<number, OpcodeName> = Object.fromEntries(
  Object.entries(OPCODE).map(([k, v]) => [v, k]),
) as Record<number, OpcodeName>;

export interface ChannelSample {
  /** null encodes a float NaN ("no sample") */
  physical: number | null;
  simulated: number | null;
  effective: number | null;
  source: number;
  policy: number;
  quality: number;
  sampleAgeMs: number;
}

interface Base {
  seq: number;
  utcMs: number;
}
interface TmBase extends Base {
  playback: boolean;
}

export interface Housekeeping extends TmBase {
  kind: 'housekeeping';
  mode: number;
  missionElapsedS: number;
  contact: number;
  sun: number;
  linkMode: number;
  channels: ChannelSample[];
  imageCount: number;
  lastImageId: number;
  captureState: number;
  recorderDepth: number;
  bootCount: number;
}
export interface Attitude extends TmBase {
  kind: 'attitude';
  q: [number, number, number, number];
  source: number;
  quality: number;
  sampleAgeMs: number;
}
/**
 * APID 10. Simulated orbit position (modeled) and the phone receiver (measured). null encodes a float NaN.
 * receiverState: 0 off, 1 permission denied, 2 no fix, 3 2D, 4 3D. The real* fields are null unless realSent and the receiver has a fix.
 */
export interface Gps extends TmBase {
  kind: 'gps';
  simLatDeg: number | null;
  simLonDeg: number | null;
  simAltKm: number | null;
  simSpeedKmS: number | null;
  receiverState: number;
  realSent: boolean;
  receiverEnabled: boolean;
  satsInView: number;
  satsUsed: number;
  meanCn0DbHz: number | null;
  hAccM: number | null;
  fixAgeS: number | null;
  realLatDeg: number | null;
  realLonDeg: number | null;
  realAltM: number | null;
  /** Network (Wi-Fi) position block; absent (undefined) in packets from an older flight side. Not the GPS receiver. */
  netState?: number;
  netAccM?: number | null;
  netAgeS?: number | null;
  netLatDeg?: number | null;
  netLonDeg?: number | null;
  netAltM?: number | null;
}
export type Vec3 = [number | null, number | null, number | null];
/** APID 2. null encodes a float NaN ("no sample"). */
export interface Sensors extends TmBase {
  kind: 'sensors';
  lightLux: number | null;
  pressureHpa: number | null;
  proximityCm: number | null;
  /** m/s^2, phone frame */
  accel: Vec3;
  /** rad/s */
  gyro: Vec3;
  /** microtesla */
  mag: Vec3;
  source: number;
  sampleAgeMs: number;
}
export interface ImageChunk extends TmBase {
  kind: 'imageChunk';
  imageId: number;
  chunkIndex: number;
  chunkCount: number;
  totalLength: number;
  crc32: number;
  dataHex: string;
}
export interface ImageListEntry {
  imageId: number;
  length: number;
  crc32: number;
  capturedUtcMs: number;
}
export type VerificationPayload =
  | { type: 'none' }
  | { type: 'capture'; imageId: number }
  | { type: 'list'; images: ImageListEntry[] }
  | { type: 'getImage'; imageId: number; chunkCount: number };
export interface Verification extends TmBase {
  kind: 'verification';
  commandId: number;
  stage: number;
  reason: number;
  payload: VerificationPayload;
}
export interface Command extends Base {
  kind: 'command';
  commandId: number;
  opcode: number;
  /** SET_MODE */
  mode?: number;
  /** SET_MODE POWER_SAVE only: seconds between engineering samples while asleep (0 = none). Optional 2 bytes after the mode. */
  engineeringIntervalS?: number;
  /** SET_GPS: receiver on/off and whether real coordinates are sent */
  gpsReceiver?: boolean;
  gpsReal?: boolean;
  /** GET_IMAGE */
  imageId?: number;
  /** SET_OVERRIDE, CLEAR_OVERRIDE */
  channel?: number;
  value?: number;
  durationS?: number;
}
export type Packet = Housekeeping | Sensors | Gps | Attitude | ImageChunk | Verification | Command;
export type PacketKind = Packet['kind'];

export type DecodeErrorCode =
  | 'truncated' | 'bad-version' | 'no-secondary-header' | 'bad-length' | 'unknown-apid' | 'short-data' | 'bad-value';

export class CodecError extends Error {
  constructor(public code: DecodeErrorCode, message?: string) {
    super(message ?? code);
  }
}
