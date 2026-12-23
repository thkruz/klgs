export type LinkCodingErrorCode = 'length' | 'parameter';

export class LinkCodingError extends Error {
  readonly code: LinkCodingErrorCode;

  constructor(code: LinkCodingErrorCode, message: string) {
    super(message);
    this.name = 'LinkCodingError';
    this.code = code;
  }
}
