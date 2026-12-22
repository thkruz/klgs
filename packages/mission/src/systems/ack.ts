import type { ConsolePosition, Role, SysView } from '../api';

type Item = SysView['master']['items'][number];

/**
 * Master caution acknowledgement for one target. Acknowledging marks the violations that exist right now (at their current level).
 * A violation that clears is forgotten; one that appears later, or that worsens from caution to warning, is unacknowledged again.
 */
export class AckStore {
  private acked = new Map<string, { level: 'caution' | 'warning' }>();
  private by: Role | null = null;
  private pos: ConsolePosition | null = null;
  private at: number | null = null;

  /** Annotate the engine's master items with their acknowledgement state and return the master block. */
  apply(items: Omit<Item, 'acked'>[]): SysView['master'] {
    const live = new Set(items.map((i) => i.mnemonic));
    for (const k of [...this.acked.keys()]) {
      const a = this.acked.get(k)!;
      const cur = items.find((i) => i.mnemonic === k);
      if (!live.has(k) || (cur && cur.level === 'warning' && a.level === 'caution')) this.acked.delete(k);
    }
    const out = items.map((i) => ({ ...i, acked: this.acked.has(i.mnemonic) }));
    if (this.acked.size === 0) { this.by = null; this.pos = null; this.at = null; }
    return { count: out.length, unacked: out.filter((i) => !i.acked).length, ackedBy: this.by, ackedAt: this.pos, ackedAtMs: this.at, items: out };
  }

  /** Acknowledge every current violation. Returns how many were newly acknowledged. */
  ack(items: Omit<Item, 'acked'>[], role: Role, now: number, position: ConsolePosition = 'FLIGHT'): number {
    let n = 0;
    for (const i of items) if (!this.acked.has(i.mnemonic) || this.acked.get(i.mnemonic)!.level !== i.level) { this.acked.set(i.mnemonic, { level: i.level }); n++; }
    if (n > 0) { this.by = role; this.pos = position; this.at = now; }
    return n;
  }
}
