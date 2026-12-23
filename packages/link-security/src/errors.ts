export type SecurityErrorCode =
  | 'MALFORMED' | 'UNSUPPORTED' | 'BAD_KEY_FILE'
  | 'UNKNOWN_KEY' | 'BAD_KEY_ID' | 'KEY_STATE' | 'KEY_IN_USE' | 'DUPLICATE_KEY' | 'KEY_MISMATCH'
  | 'UNKNOWN_SA' | 'BAD_SPI' | 'SA_STATE' | 'SA_EXISTS' | 'SA_LINK' | 'BAD_CHANNEL' | 'NO_SA'
  | 'BAD_SEQUENCE' | 'SEQUENCE_EXHAUSTED' | 'RESERVE_USED' | 'IV_REUSE' | 'BAD_WINDOW'
  | 'AUTHENTICATION' | 'UNPROTECTED' | 'UNEXPECTED_REPLY';

/** A refused operation. The message names key IDs and SPIs, and never holds key bytes. */
export class SecurityError extends Error {
  override name = 'SecurityError';
  constructor(readonly code: SecurityErrorCode, message: string) { super(message); }
  toJSON(): { name: string; code: SecurityErrorCode; message: string } {
    return { name: this.name, code: this.code, message: this.message };
  }
}
