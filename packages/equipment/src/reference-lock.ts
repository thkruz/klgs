import type { EquipmentContext } from './context';

/** A synthesiser takes this long to pull in to its reference, ms. Assumed. */
const MIN_ACQUIRE_MS = 2000;
const MAX_ACQUIRE_MS = 5000;
/** Run time is a sum of fixed steps, so a due time is met within rounding. */
const DUE_TOLERANCE_MS = 1e-6;
const STREAM = 'rf-front-end';

export interface ReferenceLockMemory {
  /** Run time at which the pull-in in progress ends. Null when none is. */
  lockDueMs: number | null;
}

export interface ReferenceLockInput {
  isPowered: boolean;
  isReferencePresent: boolean;
  isLocked: boolean;
}

/**
 * Lock of a converter's synthesiser to the station reference. Lock is lost at once with power or reference, and
 * comes back 2 to 5 s after both return. A pull-in that was interrupted keeps its due time: if power and reference
 * are back by then it locks, without a new draw.
 */
export class ReferenceLock {
  private lockDueMs: number | null;
  private isWaiting = false;

  constructor(
    private readonly ctx: EquipmentContext,
    memory?: ReferenceLockMemory,
  ) {
    this.lockDueMs = memory?.lockDueMs ?? null;
  }

  /** Returns whether the synthesiser is locked now. Call it once per step. */
  update(input: ReferenceLockInput): boolean {
    const now = this.ctx.clock.runMs();
    const canLock = input.isPowered && input.isReferencePresent;
    let isLocked = input.isLocked;

    // Further ahead than any pull-in lasts: the host reset its clock.
    if (this.lockDueMs !== null && this.lockDueMs - now > MAX_ACQUIRE_MS) this.lockDueMs = null;
    if (this.lockDueMs !== null && now >= this.lockDueMs - DUE_TOLERANCE_MS) {
      this.lockDueMs = null;
      if (canLock) isLocked = true;
    }

    if (!canLock) {
      isLocked = false;
    } else if (!isLocked && this.lockDueMs === null) {
      this.lockDueMs = now + MIN_ACQUIRE_MS + this.ctx.random(STREAM).next() * (MAX_ACQUIRE_MS - MIN_ACQUIRE_MS);
    }

    this.isWaiting = canLock && !isLocked;
    return isLocked;
  }

  /** Puts the saved due time back. Whether a pull-in was under way stays as it was: see `resume`. */
  restore(saved: ReferenceLockMemory): void {
    this.lockDueMs = saved.lockDueMs;
  }

  /** After a restore: sets whether a pull-in was under way, without advancing. */
  resume(isAcquiring: boolean): void {
    this.isWaiting = isAcquiring;
  }

  /** A pull-in is under way, as of the last update. */
  get isAcquiring(): boolean {
    return this.isWaiting && this.lockDueMs !== null;
  }

  snapshot(): ReferenceLockMemory {
    return { lockDueMs: this.lockDueMs };
  }
}
