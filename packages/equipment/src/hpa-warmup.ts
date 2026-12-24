// Tube warm-up: how much warm-up is owed as the heater goes off and on.
export interface HpaWarmupOptions {
  /** Warm-up from cold, ms. The most that is ever owed. */
  coldMs: number;
  /** An interruption shorter than this adds nothing, ms (default 5000). */
  briefInterruptionMs?: number;
  /** Warm-up added for each unit of time off (default 1.5, a modeling assumption). */
  perTimeOff?: number;
}

export interface HpaWarmupMemory {
  isHeaterOn: boolean;
  /** Owed when the heater last changed, ms. */
  owedMs: number;
  /** Run time of that change. */
  sinceRunMs: number;
  /** The output switches on when the warm-up ends. */
  isEnableRequested: boolean;
}

const BRIEF_INTERRUPTION_MS = 5000;
const PER_TIME_OFF = 1.5;

/** A powered tube is warm, an unpowered one cold. */
export function initialWarmup(options: HpaWarmupOptions, isPowered: boolean, nowMs: number): HpaWarmupMemory {
  return { isHeaterOn: isPowered, owedMs: isPowered ? 0 : options.coldMs, sinceRunMs: nowMs, isEnableRequested: false };
}

/** With the heater on, the warm-up left. With it off, the warm-up needed if power came back now. */
export function warmupRemainingMs(memory: HpaWarmupMemory, options: HpaWarmupOptions, nowMs: number): number {
  const elapsed = Math.max(0, nowMs - memory.sinceRunMs);
  // A save can come from a station with a longer warm-up.
  const owedMs = Math.min(options.coldMs, memory.owedMs);
  if (memory.isHeaterOn) return Math.max(0, owedMs - elapsed);
  if (elapsed < (options.briefInterruptionMs ?? BRIEF_INTERRUPTION_MS)) return owedMs;
  return Math.min(options.coldMs, owedMs + (options.perTimeOff ?? PER_TIME_OFF) * elapsed);
}

export function followHeater(memory: HpaWarmupMemory, options: HpaWarmupOptions, isPowered: boolean, nowMs: number): void {
  if (memory.isHeaterOn === isPowered) return;
  memory.owedMs = warmupRemainingMs(memory, options, nowMs);
  memory.isHeaterOn = isPowered;
  memory.sinceRunMs = nowMs;
}
