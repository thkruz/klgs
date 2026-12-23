import { describe, expect, it } from 'vitest';
import { FrameDecoder, type FrameDecoderInput, modcodFor, readFrames } from '../src/index';

const QPSK_HALF = modcodFor('QPSK', '1/2')!;
/** A locked QPSK 1/2 carrier this far over its threshold. */
const at = (marginDb: number, more: Partial<FrameDecoderInput> = {}): FrameDecoderInput => ({
  modulation: 'QPSK', fec: '1/2', esN0Db: QPSK_HALF.thresholdEsN0Db + marginDb, symbolRateHz: 1e6, hasCarrier: true, hasLock: true, ...more,
});

describe('readFrames', () => {
  it('goes from good to no sync as the margin shrinks', () => {
    expect([5, 0.5, -0.3, -1.5].map((marginDb) => readFrames(at(marginDb)).quality)).toEqual(['good', 'degraded', 'critical', 'no-sync']);
  });

  it("takes the demodulator's word for a low margin", () => {
    expect([readFrames(at(5, { isLowMargin: true })).quality, readFrames(at(0.5, { isLowMargin: false })).quality]).toEqual(['degraded', 'good']);
  });

  it('decodes nothing without a carrier, a lock or a known MODCOD', () => {
    for (const more of [{ hasCarrier: false }, { hasLock: false }, { modulation: 'CW' as FrameDecoderInput['modulation'] }]) {
      expect(readFrames(at(10, more))).toMatchObject({ hasFrameSync: false, quality: 'no-sync', packetErrorRate: 1, decodedBitErrorRate: 0.5 });
    }
    expect(readFrames(at(10, { hasCarrier: false })).channelBitErrorRate).toBe(0.5);
  });

  it('gives the data rate the carrier is made for: 1 Msps x 2 bits x 1/2', () => {
    expect(readFrames(at(5)).informationRateBps).toBeCloseTo(1e6, 0);
  });
});

describe('FrameDecoder', () => {
  it('counts the expected number of failed frames, whatever the step', () => {
    const { packetErrorRate, framesPerSecond } = readFrames(at(-0.3));
    const expected = Math.floor(packetErrorRate * framesPerSecond * 600);
    expect(expected).toBeGreaterThan(1);
    for (const stepMs of [100, 1000, 7500]) {
      const decoder = new FrameDecoder();
      for (let t = 0; t < 600_000; t += stepMs) decoder.update(at(-0.3), stepMs);
      expect(Math.abs(decoder.state.failedFrames - expected)).toBeLessThanOrEqual(1);
    }
  });

  it('counts nothing while out of sync', () => {
    const decoder = new FrameDecoder();
    decoder.update(at(-0.3, { hasLock: false }), 600_000);
    expect(decoder.state.failedFrames).toBe(0);
  });

  it('goes on from a save as if it had not stopped', () => {
    const [plain, first] = [new FrameDecoder(), new FrameDecoder()];
    for (let i = 0; i < 25; i++) for (const decoder of [plain, first]) decoder.update(at(-0.3), 700);
    const second = new FrameDecoder();
    second.restore(JSON.parse(JSON.stringify(first.snapshot())));
    for (let i = 0; i < 25; i++) for (const decoder of [plain, second]) decoder.update(at(-0.3), 700);
    expect(second.snapshot()).toEqual(plain.snapshot());
    second.reset();
    expect(second.snapshot()).toEqual(new FrameDecoder().snapshot());
  });
});
