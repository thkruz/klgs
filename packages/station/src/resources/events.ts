import type { ResourceEvent, ResourceTimes, ResourceView } from './types';

/**
 * One event for each status that differs between two readings. A null `before`, as for the first reading after a
 * restore, gives none. A change that starts and ends between two readings is missed.
 */
export function resourceEvents(before: readonly ResourceView[] | null, now: readonly ResourceView[], { runMs, utcMs }: ResourceTimes): ResourceEvent[] {
  if (!before) return [];
  return now.flatMap(({ name, stat }) => {
    const was = before.find((r) => r.name.type === name.type && r.name.instance === name.instance);
    return was && was.stat !== stat ? [{ name: { ...name }, event: 'statusChange' as const, value: stat, runMs, utcMs }] : [];
  });
}
