import { describe, expect, it } from 'vitest';
import { LinkEncryptor } from '../src';

const DAY_MS = 86_400_000;

function unit(validDays = 90) {
  const clock = { now: 1e12, nowMs: () => clock.now };
  const encryptor = new LinkEncryptor({}, clock);
  encryptor.loadKey('K1', validDays);
  return { clock, encryptor };
}

describe('LinkEncryptor', () => {
  it('counts the key life down, asks for a new key and then expires', () => {
    const { clock, encryptor } = unit();
    expect([encryptor.keyDaysLeft, encryptor.keyStatus]).toEqual([90, 'Valid']);
    clock.now += 82.5 * DAY_MS;
    expect([encryptor.keyDaysLeft, encryptor.keyStatus]).toEqual([8, 'Valid']);
    clock.now += 0.5 * DAY_MS;
    expect(encryptor.conditions()).toEqual([{ code: 'key-rotation-due', daysLeft: 7 }]);
    clock.now += 7 * DAY_MS;
    expect([encryptor.keyDaysLeft, encryptor.keyStatus]).toEqual([0, 'Expired']);
    expect([encryptor.isEncrypting, encryptor.isDecrypting]).toEqual([false, false]);
  });

  it('keeps a life that was set, and counts on from it', () => {
    const { clock, encryptor } = unit();
    encryptor.setKeyLifeLeftDays(4);
    clock.now += 1000;
    expect([encryptor.keyDaysLeft, encryptor.keyStatus]).toEqual([4, 'Pending Rotation']);
    clock.now += DAY_MS;
    expect(encryptor.keyDaysLeft).toBe(3);
  });

  it('cannot decrypt, but still encrypts, when the far end changed its key', () => {
    const { encryptor } = unit();
    encryptor.state.isFarEndKeyDifferent = true;
    expect(encryptor.keyStatus).toBe('Mismatch');
    expect([encryptor.isEncrypting, encryptor.isDecrypting, encryptor.isRxAuthenticated]).toEqual([true, false, false]);
    encryptor.loadKey('K2', 63);
    expect([encryptor.keyStatus, encryptor.keyDaysLeft, encryptor.isRxAuthenticated]).toEqual(['Valid', 63, true]);
  });

  it('loses its key when zeroized and works again only after a new key and mode', () => {
    const { clock, encryptor } = unit();
    encryptor.zeroize();
    expect(encryptor.conditions().map((c) => c.code)).toEqual(['zeroized', 'tx-disabled', 'rx-disabled']);
    expect(encryptor.state.zeroizedAtMs).toBe(clock.now);
    expect(encryptor.setMode('tx', 'ACTIVE')).toBe(false);
    encryptor.loadKey('K2', 90);
    expect(encryptor.isEncrypting).toBe(false);
    expect(encryptor.setMode('tx', 'ACTIVE')).toBe(true);
    expect([encryptor.isEncrypting, encryptor.isDecrypting]).toEqual([true, false]);
  });

  it('has no authentication tag without GCM', () => {
    const { encryptor } = unit();
    encryptor.state.algorithm = 'AES-256-CBC';
    expect([encryptor.isDecrypting, encryptor.isRxAuthenticated, encryptor.isTxAuthenticated]).toEqual([true, false, false]);
  });

  it('comes back from a snapshot as it was', () => {
    const { clock, encryptor } = unit();
    encryptor.setKeyLifeLeftDays(4);
    const saved = JSON.parse(JSON.stringify(encryptor.snapshot()));
    const other = new LinkEncryptor({}, clock);
    other.restore(saved);
    expect(other.snapshot()).toEqual(encryptor.snapshot());
    expect(other.keyDaysLeft).toBe(4);
  });
});
