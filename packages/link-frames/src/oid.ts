// Data of only-idle-data frames, 132.0-B-3 section 4.1.4.6.2: LFSR 1 + D + D^2 + D^22 + D^32, Fibonacci form.
export class OidSequence {
  private state: number;

  /** The seed is all ones at device start-up; the register is never restarted. */
  constructor(state = 0xffffffff) {
    this.state = state >>> 0;
  }

  next(length: number): Uint8Array {
    const out = new Uint8Array(length);
    let s = this.state;
    for (let i = 0; i < length; i++) {
      let byte = 0;
      for (let bit = 0; bit < 8; bit++) {
        byte = (byte << 1) | (s >>> 31);
        const feedback = (s ^ (s >>> 1) ^ (s >>> 21) ^ (s >>> 31)) & 1;
        s = ((s << 1) | feedback) >>> 0;
      }
      out[i] = byte;
    }
    this.state = s;
    return out;
  }

  snapshot(): number {
    return this.state;
  }
}
