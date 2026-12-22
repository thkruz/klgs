import type { Clock } from './context';

/** Fixed step clock for a host that has none of its own, and for tests. */
export class SimulationClock implements Clock {
  private steps = 0;

  constructor(
    private readonly epochUtcMs = 0,
    readonly stepsPerSecond = 60,
  ) {}

  step(count = 1): void {
    if (!Number.isInteger(count) || count < 0) throw new Error(`step count must be a whole number, got ${count}`);
    this.steps += count;
  }

  runMs(): number {
    // Multiply first, so long runs do not collect rounding error.
    return (this.steps * 1000) / this.stepsPerSecond;
  }

  nowMs(): number {
    return this.epochUtcMs + this.runMs();
  }
}
