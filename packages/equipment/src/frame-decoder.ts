/**
 * The frame decoder behind a demodulator: frame sync, error rates and the count of failed frames.
 *
 * The MODCOD (`modcod.ts`) fixes the frame error rate at the carrier's Es/N0. Everything here follows from that rate:
 * decoded BER = PER x pre-FEC BER, and frames lost per second = PER x frames per second.
 */
import { codedPer, DEGRADED_MARGIN_DB, framesPerSecond, informationRateBps, modcodFor, uncodedBer } from './modcod';
import type { FECType, ModulationType } from './units';

/** Frame sync holds while fewer than this fraction of frames fail. */
export const FRAME_SYNC_MAX_PER = 0.1;
/** Frame errors at or above this rate make the channel critical. */
export const CRITICAL_PER = 1e-3;
/** Quasi-error-free. Frame errors at or above this rate make the channel degraded. */
export const QEF_PER = 1e-7;

export interface FrameDecoderInput {
  modulation: ModulationType;
  fec: FECType;
  /** Es/N0 after the converter. */
  esN0Db: number;
  symbolRateHz: number;
  hasCarrier: boolean;
  /** The demodulator is locked. */
  hasLock: boolean;
  /** Locked with little margin, as the demodulator reports it. Without it the margin over the threshold decides. */
  isLowMargin?: boolean;
}

export type ChannelQuality = 'no-sync' | 'critical' | 'degraded' | 'good';

export interface FrameDecoderReading {
  hasFrameSync: boolean;
  quality: ChannelQuality;
  /** Fraction of frames that fail. 1 while nothing is decoded. */
  packetErrorRate: number;
  /** Before decoding. 0.5 without a carrier. */
  channelBitErrorRate: number;
  /** After decoding. 0.5 while nothing is decoded. */
  decodedBitErrorRate: number;
  /** Frames the carrier brings, also while they fail. 0 without a MODCOD. */
  framesPerSecond: number;
  /** Data rate the carrier is made for. 0 without a MODCOD. */
  informationRateBps: number;
}

/** What a decoder makes of a carrier at this moment. It has no memory. */
export function readFrames(input: FrameDecoderInput): FrameDecoderReading {
  const { modulation, fec, esN0Db, symbolRateHz, hasCarrier, hasLock } = input;
  const modcod = modcodFor(modulation, fec);
  const isDecoding = hasCarrier && hasLock && modcod !== null;
  const packetErrorRate = isDecoding ? codedPer(esN0Db, modcod) : 1;
  const channelBitErrorRate = hasCarrier ? uncodedBer(esN0Db, modulation) : 0.5;
  const hasFrameSync = isDecoding && packetErrorRate < FRAME_SYNC_MAX_PER;
  const frameRateHz = modcod ? framesPerSecond(symbolRateHz, modcod) : 0;
  const isLowMargin = input.isLowMargin ?? (modcod !== null && esN0Db - modcod.thresholdEsN0Db < DEGRADED_MARGIN_DB);

  let quality: ChannelQuality = 'good';
  if (!hasFrameSync) quality = 'no-sync';
  else if (packetErrorRate >= CRITICAL_PER || Math.round(packetErrorRate * frameRateHz) > 0) quality = 'critical';
  else if (packetErrorRate >= QEF_PER || isLowMargin) quality = 'degraded';

  return {
    hasFrameSync,
    quality,
    packetErrorRate,
    channelBitErrorRate,
    decodedBitErrorRate: isDecoding ? packetErrorRate * channelBitErrorRate : 0.5,
    framesPerSecond: frameRateHz,
    informationRateBps: modcod ? informationRateBps(symbolRateHz, modcod) : 0,
  };
}

export interface FrameDecoderState {
  /** Frames that failed while in sync, since the last reset. */
  failedFrames: number;
}

export interface FrameDecoderMemory {
  /** The part of a failed frame not counted yet. */
  failedFraction: number;
  hadLock: boolean;
}

/** Counts failed frames. The count is the expected one, so the same run always gives the same number. */
export class FrameDecoder {
  constructor(
    readonly state: FrameDecoderState = { failedFrames: 0 },
    private memory: FrameDecoderMemory = { failedFraction: 0, hadLock: false }
  ) {}

  /** One step of `elapsedMs`. */
  update(input: FrameDecoderInput, elapsedMs: number): FrameDecoderReading {
    const reading = readFrames(input);
    if (input.hasLock && !this.memory.hadLock) this.memory.failedFraction = 0;
    this.memory.hadLock = input.hasLock;
    if (reading.hasFrameSync) {
      const failed = this.memory.failedFraction + (reading.packetErrorRate * reading.framesPerSecond * Math.max(0, elapsedMs)) / 1000;
      this.state.failedFrames += Math.floor(failed);
      this.memory.failedFraction = failed - Math.floor(failed);
    }
    return reading;
  }

  reset(): void {
    this.state.failedFrames = 0;
    this.memory = { failedFraction: 0, hadLock: false };
  }

  snapshot(): { state: FrameDecoderState; memory: FrameDecoderMemory } {
    return structuredClone({ state: { failedFrames: this.state.failedFrames }, memory: this.memory });
  }

  restore(saved: { state: FrameDecoderState; memory?: FrameDecoderMemory }): void {
    this.state.failedFrames = saved.state.failedFrames;
    if (saved.memory) this.memory = structuredClone(saved.memory);
  }
}
