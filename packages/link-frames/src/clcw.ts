// Communications link control word, 232.0-B-4 section 4.2.1.
import { fail, int } from './errors';

export interface Clcw {
  statusField: number;
  /** 1 for COP-1. */
  copInEffect: number;
  vcid: number;
  noRf: boolean;
  noBitLock: boolean;
  lockout: boolean;
  wait: boolean;
  retransmit: boolean;
  /** Two low bits of the FARM-B counter. */
  farmB: number;
  /** V(R), the next expected frame sequence number. */
  reportValue: number;
}

export const CLCW_LENGTH = 4;

export function encodeClcw(c: Clcw): Uint8Array {
  int(c.statusField, 'status field', 7);
  int(c.copInEffect, 'COP in effect', 1, 1);
  int(c.vcid, 'virtual channel', 63);
  int(c.farmB, 'FARM-B counter', 3);
  int(c.reportValue, 'report value', 255);
  // Bits 0 to 2, control word type and version, are zero.
  return Uint8Array.of(
    (c.statusField << 2) | c.copInEffect,
    c.vcid << 2,
    (c.noRf ? 0x80 : 0) | (c.noBitLock ? 0x40 : 0) | (c.lockout ? 0x20 : 0) | (c.wait ? 0x10 : 0) | (c.retransmit ? 0x08 : 0) | (c.farmB << 1),
    c.reportValue,
  );
}

export function decodeClcw(b: Uint8Array): Clcw {
  if (b.length !== CLCW_LENGTH) fail('length', `a CLCW has 4 octets, not ${b.length}`);
  if (b[0]! & 0x80) fail('field', 'control word type 1: this report is not a CLCW');
  if (b[0]! & 0x60) fail('version', 'CLCW version number');
  if ((b[0]! & 3) !== 1) fail('field', 'COP in effect is not COP-1');
  if (b[1]! & 3 || b[2]! & 1) fail('field', 'reserved spare bits set');
  const f = b[2]!;
  return {
    statusField: (b[0]! >> 2) & 7, copInEffect: b[0]! & 3, vcid: b[1]! >> 2,
    noRf: !!(f & 0x80), noBitLock: !!(f & 0x40), lockout: !!(f & 0x20), wait: !!(f & 0x10), retransmit: !!(f & 0x08),
    farmB: (f >> 1) & 3, reportValue: b[3]!,
  };
}
