import { byStart } from './conflicts';

/** A span of time in UTC milliseconds. */
export interface TimeSpan { startMs: number; endMs: number }

/** The time covered by the spans, in order; overlapping or touching ones become one. */
export const mergeSpans = (spans: readonly TimeSpan[]): TimeSpan[] => {
  const merged: TimeSpan[] = [];

  for (const { startMs, endMs } of [...spans].sort(byStart)) {
    const last = merged.at(-1);

    if (last && startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, endMs);
    } else {
      merged.push({ startMs, endMs });
    }
  }

  return merged;
};

/** The parts of the window in which no contact runs, in order. */
export const contactGaps = (contacts: readonly TimeSpan[], window: TimeSpan): TimeSpan[] => {
  const gaps: TimeSpan[] = [];
  let from = window.startMs;

  for (const next of [...mergeSpans(contacts), { startMs: window.endMs, endMs: window.endMs }]) {
    const endMs = Math.min(next.startMs, window.endMs);

    if (endMs > from) {
      gaps.push({ startMs: from, endMs });
    }
    from = Math.max(from, next.endMs);
  }

  return gaps;
};
