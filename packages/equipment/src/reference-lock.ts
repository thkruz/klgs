import type { EquipmentContext } from './context';

const MIN_DELAY_MS = 2000;
const MAX_DELAY_MS = 5000;

/**
 * A synthesiser pulling in to the station 10 MHz reference. Lock takes 2 to 5 s. Losing power or the reference drops
 * the lock and the pending acquisition.
 */
export class ReferenceLock {
  private lockDueMs: number | null = null;

  constructor(
    private readonly ctx: EquipmentContext,
    memory?: { lockDueMs: number | null },
  ) {
    if (memory) this.lockDueMs = memory.lockDueMs;
  }

  update(input: { isPowered: boolean; isReferencePresent: boolean; isLocked: boolean }): boolean {
    if (!input.isPowered || !input.isReferencePresent) {
      this.lockDueMs = null;
      return false;
    }
    if (input.isLocked) {
      this.lockDueMs = null;
      return true;
    }
    const now = this.ctx.clock.runMs();
    // A due time further off than any delay means the host reset its clock.
    if (this.lockDueMs === null || this.lockDueMs - now > MAX_DELAY_MS) {
      this.lockDueMs = now + this.ctx.random('rf-front-end').uniform(MIN_DELAY_MS, MAX_DELAY_MS);
      return false;
    }
    if (now + 1e-6 < this.lockDueMs) return false;
    this.lockDueMs = null;
    return true;
  }

  get isAcquiring(): boolean {
    return this.lockDueMs !== null;
  }

  snapshot(): { lockDueMs: number | null } {
    return { lockDueMs: this.lockDueMs };
  }
}
