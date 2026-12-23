// Sorted, disjoint, non-touching ranges of octets, `end` excluded.
import type { Range } from './pdu';

export class RangeSet {
  readonly list: Range[] = [];

  /** Adds [start, end) and returns the parts that were not held before. */
  add(start: number, end: number): Range[] {
    if (end <= start) return [];
    const fresh = this.gaps(start, end);
    let i = 0;
    while (i < this.list.length && this.list[i]!.end < start) i++;
    let j = i;
    while (j < this.list.length && this.list[j]!.start <= end) j++;
    if (j > i) {
      start = Math.min(start, this.list[i]!.start);
      end = Math.max(end, this.list[j - 1]!.end);
    }
    this.list.splice(i, j - i, { start, end });
    return fresh;
  }

  /**
   * Adds many ranges with one sort, and keeps the first `limit` separate ones; the rest are dropped.
   * Returns the number of ranges looked at.
   */
  addAll(more: Range[], limit: number): number {
    const all = [...this.list, ...more].sort((a, b) => a.start - b.start);
    this.list.length = 0;
    for (const r of all) {
      const last = this.list.at(-1);
      if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
      else if (this.list.length < limit) this.list.push({ ...r });
    }
    return all.length;
  }

  /** True when adding [start, end) would make one more separate range. */
  isIsland(start: number, end: number): boolean {
    return !this.list.some((r) => r.start <= end && r.end >= start);
  }

  /** The parts of [from, to) that are not held, at most `limit` of them. */
  gaps(from: number, to: number, limit = Infinity): Range[] {
    const out: Range[] = [];
    let at = from;
    for (const r of this.list) {
      if (at >= to || out.length >= limit) break;
      if (r.end <= at) continue;
      if (r.start > at) out.push({ start: at, end: Math.min(r.start, to) });
      at = r.end;
    }
    if (at < to && out.length < limit) out.push({ start: at, end: to });
    return out;
  }

  /** Removes and returns up to `max` octets from the front. */
  shift(max: number): Range | undefined {
    const r = this.list[0];
    if (!r) return undefined;
    const end = Math.min(r.end, r.start + max);
    const out = { start: r.start, end };
    if (end === r.end) this.list.shift();
    else r.start = end;
    return out;
  }

  get end(): number { return this.list.at(-1)?.end ?? 0; }
  get size(): number { return this.list.reduce((n, r) => n + r.end - r.start, 0); }
  covers(to: number): boolean { return to === 0 || (this.list[0]?.start === 0 && this.list[0].end >= to); }
  clear(): void { this.list.length = 0; }
}
