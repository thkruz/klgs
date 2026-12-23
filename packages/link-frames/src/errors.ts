export type LinkFrameErrorCode = 'length' | 'truncated' | 'version' | 'field' | 'scid' | 'crc' | 'time';

/** Bytes or arguments that break a format. `code` says which kind of rule. */
export class LinkFrameError extends Error {
  override name = 'LinkFrameError';
  constructor(readonly code: LinkFrameErrorCode, message: string) { super(message); }
}

export function fail(code: LinkFrameErrorCode, message: string): never {
  throw new LinkFrameError(code, message);
}

/** A whole number from `min` to `max`, or a `field` error. */
export function int(v: number, what: string, max: number, min = 0): number {
  if (!Number.isInteger(v) || v < min || v > max) fail('field', `${what}: ${v} is not from ${min} to ${max}`);
  return v;
}
