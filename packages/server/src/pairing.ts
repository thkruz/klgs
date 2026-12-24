import { randomInt } from '@klgs/host/crypto';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export class TokenStore {
  private token = '';
  private expiresAtMs = 0;
  private used = true;
  constructor(private devToken: string | undefined, private ttlMs = 10 * 60_000, private now: () => number = Date.now) {}

  private fresh() {
    let t = '';
    for (let i = 0; i < 6; i++) t += ALPHABET[randomInt(ALPHABET.length)];
    this.token = t; this.expiresAtMs = this.now() + this.ttlMs; this.used = false;
  }
  current(): { token: string; expiresAtMs: number } {
    if (this.used || this.now() >= this.expiresAtMs) this.fresh();
    return { token: this.token, expiresAtMs: this.expiresAtMs };
  }
  regenerate() { this.fresh(); return this.current(); }
  /** True once for the displayed token; always true for the dev token. */
  consume(candidate: string | null): boolean {
    if (!candidate) return false;
    if (this.devToken && candidate === this.devToken) return true;
    this.current();
    if (!this.used && this.now() < this.expiresAtMs && candidate.toUpperCase() === this.token) {
      this.used = true;
      return true;
    }
    return false;
  }
}
