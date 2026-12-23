/** Sequence numbers are 8 bits: all arithmetic on them is modulo 256 (232.1-B-2 sections 5.2.1 and 6.2.1). */
export const SEQUENCE_MODULUS = 256;

export type Cop1ErrorCode = 'bad-parameter' | 'bad-argument' | 'bad-snapshot' | 'busy';

/** A mistake of the caller. What the link does wrong is never an exception: it is a state, an alert or a discard. */
export class Cop1Error extends Error {
  override name = 'Cop1Error';
  constructor(readonly code: Cop1ErrorCode, message: string) { super(message); }
}

/** The two control commands of a Type-BC frame (232.1-B-2 section 6.3.2.1). */
export type ControlCommand = { type: 'unlock' } | { type: 'set-vr'; vr: number };

/** The CLCW fields that belong to COP-1. "No RF" and "no bit lock" are not in the state tables and stay with the caller. */
export interface ClcwReport {
  lockout: boolean;
  wait: boolean;
  retransmit: boolean;
  /** The two low bits of the FARM-B counter. FOP-1 does not read it. */
  farmB: number;
  /** N(R): the next sequence number that FARM-1 expects. */
  reportValue: number;
}

export const mod256 = (n: number): number => n & 0xff;

export const isWhole = (n: unknown, min: number, max: number): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max;

export const isSequence = (n: unknown): n is number => isWhole(n, 0, 255);

export function isControlCommand(c: unknown): c is ControlCommand {
  if (typeof c !== 'object' || c === null || !('type' in c)) return false;
  return c.type === 'unlock' || (c.type === 'set-vr' && 'vr' in c && isSequence(c.vr));
}
