export const APID = { HOUSEKEEPING: 1, SENSORS: 2, ATTITUDE: 3, COMMAND: 5, IMAGE_CHUNK: 8, VERIFICATION: 9, GPS: 10, CRAFT_STATUS: 11, FILE_PDU: 13 } as const;
export const OPCODE = {
  PING: 1, SET_MODE: 2, CAPTURE: 3, LIST_IMAGES: 4, GET_IMAGE: 5, SET_OVERRIDE: 6, CLEAR_OVERRIDE: 7, SET_GPS: 8, SET_FAULT: 9,
  SET_POINTING: 10, SET_EQUIPMENT: 11,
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
  /** The receiver itself is modeled. Always set by the decoder; false when left out of an encode. */
  receiverSimulated?: boolean;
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
  /** 1 only when every fitted sensor is physical */
  source: number;
  sampleAgeMs: number;
  /** Source of light, pressure, proximity, accel, gyro and mag; absent in packets without the block. */
  fieldSources?: number[];
}
/** APID 11. Vectors are body x, y, z; panels are +X, -X, +Y, -Y, +Z, -Z. */
export interface CraftStatus extends TmBase {
  kind: 'craftStatus';
  wheelRpm: Vec3;
  /** A m^2 */
  dipoleAm2: Vec3;
  /** W */
  panelW: (number | null)[];
  source: number;
  /** Onboard control; absent in packets from before it. Codes: enums controlMode and modeReason in the dictionary. */
  control?: { mode: number; modeReason: number; sunAngleDeg: number | null };
  /** Temperatures of the six faces and the inside, degC. Comes only after a control block. */
  thermal?: { tempC: (number | null)[]; heaterOn: boolean };
  /** What the craft was told to point at (enum pointing) and how far its camera side is from the Earth's center. Comes only after a thermal block. */
  pointing?: { target: number; nadirAngleDeg: number | null };
  /** The setting of each item of the dictionary enum equipment, in its order; 255 = not fitted. Comes only after a pointing block. */
  equipment?: number[];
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
  | { type: 'getImage'; imageId: number; chunkCount: number }
  /** GET_IMAGE by CFDP: the transaction that carries the picture. */
  | { type: 'getImageFile'; imageId: number; transaction: number };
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
  /** GET_IMAGE: [first chunk, number of chunks]; absent asks for the whole image. For a craft with the imageRanges capability. */
  imageRanges?: [number, number][];
  /** SET_FAULT: a number of the dictionary enum fault, and whether it is switched on */
  fault?: number;
  active?: boolean;
  /** SET_POINTING: a number of the dictionary enum pointing */
  pointing?: number;
  /** SET_EQUIPMENT: a number of the dictionary enum equipment, and one of that item's setting enum */
  item?: number;
  setting?: number;
  /** SET_OVERRIDE, CLEAR_OVERRIDE */
  channel?: number;
  value?: number;
  durationS?: number;
}
export type Packet = Housekeeping | Sensors | CraftStatus | Gps | Attitude | ImageChunk | Verification | Command;
export type PacketKind = Packet['kind'];

export type DecodeErrorCode =
  | 'truncated' | 'bad-version' | 'no-secondary-header' | 'bad-length' | 'unknown-apid' | 'short-data' | 'bad-value';

export class CodecError extends Error {
  constructor(public code: DecodeErrorCode, message?: string) {
    super(message ?? code);
  }
}
