/** Time as the host sees it. Equipment never reads the computer's clock. */
export interface Clock {
  /** Milliseconds of simulated running time. Drives device behavior. */
  runMs(): number;
  /** UTC of the session, ms. Stamps events only. */
  nowMs(): number;
}

export interface RandomStream {
  /** Uniform in [0, 1). */
  next(): number;
  uniform(min: number, max: number): number;
  /** Standard normal draw. */
  gaussian(): number;
}

/** What a host supplies to every device. Two sessions never share one. */
export interface EquipmentContext {
  clock: Clock;
  /** The named random stream of this session. The same name returns the same stream. */
  random(name: string): RandomStream;
}
