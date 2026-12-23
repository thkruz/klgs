export type CfdpErrorCode = 'truncated' | 'length' | 'version' | 'field' | 'crc' | 'limit';

/** The one error this package throws: bytes or arguments that break a rule. `code` says which kind. */
export class CfdpError extends Error {
  override name = 'CfdpError';
  constructor(readonly code: CfdpErrorCode, message: string) { super(message); }
}

export function fail(code: CfdpErrorCode, message: string): never {
  throw new CfdpError(code, message);
}

/** A whole number from `min` to `max`, or a `field` error. */
export function int(v: number, what: string, max: number, min = 0): number {
  if (!Number.isInteger(v) || v < min || v > max) fail('field', `${what}: ${v} is not from ${min} to ${max}`);
  return v;
}
