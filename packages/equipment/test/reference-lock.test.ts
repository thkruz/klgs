import { describe, expect, it } from 'vitest';
import { ReferenceLock } from '../src/reference-lock';
import { context, roundTrip } from './rx-rig';

const on = { isPowered: true, isReferencePresent: true };

function rig() {
  const ctx = context();
  const lock = new ReferenceLock(ctx);
  let isLocked = false;
  const run = (ms: number, input = on, target: ReferenceLock = lock) => {
    for (let n = Math.round((ms * 60) / 1000); n > 0; n--) {
      ctx.clock.step();
      isLocked = target.update({ ...input, isLocked });
    }
    return isLocked;
  };
  return { ctx, lock, run };
}

describe('ReferenceLock', () => {
  it('locks 2 to 5 s after power and reference are there, by the seeded draw', () => {
    const { ctx, lock, run } = rig();
    expect(run(1000 / 60)).toBe(false);
    const delay = lock.snapshot().lockDueMs! - ctx.clock.runMs();
    expect(delay).toBeCloseTo(2000 + context().random('rf-front-end').next() * 3000, 6);
    expect(lock.isAcquiring).toBe(true);
    expect(run(delay - 50)).toBe(false);
    expect(run(100)).toBe(true);
    expect(lock.isAcquiring).toBe(false);
  });

  it('drops lock at once without power or reference', () => {
    const { run } = rig();
    expect(run(6000)).toBe(true);
    expect(run(20, { ...on, isReferencePresent: false })).toBe(false);
    expect(run(6000)).toBe(true);
    expect(run(20, { ...on, isPowered: false })).toBe(false);
  });

  it('keeps the due time through a short interruption and spends one that ends without power', () => {
    const { lock, run } = rig();
    run(100);
    const due = lock.snapshot().lockDueMs;
    run(100, { ...on, isReferencePresent: false });
    run(100);
    expect(lock.snapshot().lockDueMs).toBe(due);
    expect(run(6000, { ...on, isPowered: false })).toBe(false);
    expect(lock.snapshot().lockDueMs).toBeNull();
  });

  it('finishes a pull-in restored from a save', () => {
    const { ctx, lock, run } = rig();
    run(1000);
    const restored = new ReferenceLock(ctx, roundTrip(lock.snapshot()));
    const due = restored.snapshot().lockDueMs!;
    expect(run(due - ctx.clock.runMs() - 50, on, restored)).toBe(false);
    expect(run(100, on, restored)).toBe(true);
  });

  it('draws again when the host clock was reset', () => {
    const ctx = context();
    const lock = new ReferenceLock(ctx, { lockDueMs: 1e7 });
    lock.update({ ...on, isLocked: false });
    expect(lock.snapshot().lockDueMs).toBeLessThanOrEqual(5000);
  });
});
