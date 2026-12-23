export type TdmErrorCode = 'size' | 'line' | 'syntax' | 'structure' | 'keyword' | 'metadata' | 'value' | 'time' | 'order';

/** Text or a message that breaks the format. `code` says which kind of rule; `line` counts from 1 and is set by the reader. */
export class TdmError extends Error {
  override name = 'TdmError';
  constructor(readonly code: TdmErrorCode, message: string, readonly line?: number) {
    super(line === undefined ? message : `line ${line}: ${message}`);
  }
}

export function fail(code: TdmErrorCode, message: string, line?: number): never {
  throw new TdmError(code, message, line);
}
