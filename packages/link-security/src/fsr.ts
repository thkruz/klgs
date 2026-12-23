// The frame security report: 355.1 section 4.2.2. It is an operational control field of type 2.
import { SecurityError } from './errors';
import type { ProcessResult } from './sdls';

export interface FrameSecurityReport {
  /** Stays set from the first bad frame until the alarm reset command. */
  readonly alarm: boolean;
  /** These three are about the last frame only. */
  readonly badSequence: boolean;
  readonly badMac: boolean;
  readonly badSa: boolean;
  readonly lastSpi: number;
  /** The low 8 bits of the number in the last frame. */
  readonly lastSequence: number;
}

export function encodeFsr(r: FrameSecurityReport): Uint8Array {
  if (!Number.isInteger(r.lastSpi) || r.lastSpi < 0 || r.lastSpi > 0xffff) throw new RangeError('last SPI out of range');
  if (!Number.isInteger(r.lastSequence) || r.lastSequence < 0 || r.lastSequence > 0xff) throw new RangeError('last sequence number out of range');
  // Control word type 1, then version '100'.
  const first = 0b1100_0000 | (r.alarm ? 8 : 0) | (r.badSequence ? 4 : 0) | (r.badMac ? 2 : 0) | (r.badSa ? 1 : 0);
  return Uint8Array.of(first, r.lastSpi >> 8, r.lastSpi & 0xff, r.lastSequence);
}

/** True for a control field that holds a type 2 report. A CLCW has type 0. */
export function isFsr(ocf: Uint8Array): boolean { return ocf.length === 4 && (ocf[0] & 0x80) !== 0; }

export function decodeFsr(ocf: Uint8Array): FrameSecurityReport {
  if (ocf.length !== 4) throw new SecurityError('MALFORMED', 'a frame security report has 4 octets');
  if (ocf[0] >> 4 !== 0b1100) throw new SecurityError('MALFORMED', 'not a frame security report of version 100');
  return {
    alarm: (ocf[0] & 8) !== 0, badSequence: (ocf[0] & 4) !== 0, badMac: (ocf[0] & 2) !== 0, badSa: (ocf[0] & 1) !== 0,
    lastSpi: (ocf[1] << 8) | ocf[2], lastSequence: ocf[3],
  };
}

const QUIET: FrameSecurityReport = { alarm: false, badSequence: false, badMac: false, badSa: false, lastSpi: 0, lastSequence: 0 };

/** Keeps the report of a receiver over all its channels and SAs. */
export class SecurityMonitor {
  #report: FrameSecurityReport;
  constructor(report: FrameSecurityReport = QUIET) { this.#report = { ...report }; }
  get report(): FrameSecurityReport { return this.#report; }

  note(result: Pick<ProcessResult, 'status' | 'spi' | 'counter'>): void {
    const { status, spi, counter } = result;
    this.#report = {
      alarm: this.#report.alarm || status !== 'ok',
      badSequence: status === 'bad-sequence', badMac: status === 'bad-mac', badSa: status === 'bad-spi',
      lastSpi: spi, lastSequence: Number(counter & 0xffn),
    };
  }
  resetAlarm(): void { this.#report = { ...this.#report, alarm: false }; }
  toJSON(): FrameSecurityReport { return this.#report; }
}
