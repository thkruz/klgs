import { describe, expect, it } from 'vitest';
import { AckStore } from '../src/systems/ack';

const item = (mnemonic: string, level: 'caution' | 'warning' = 'caution') => ({ mnemonic, blockId: 'b', blockLabel: 'B', level, since: 1, text: 't' });

describe('master caution acknowledgement', () => {
  it('starts unacknowledged and counts every violation', () => {
    const a = new AckStore();
    const m = a.apply([item('X'), item('Y')]);
    expect(m.count).toBe(2); expect(m.unacked).toBe(2); expect(m.items.every((i) => !i.acked)).toBe(true);
  });
  it('acknowledging keeps items listed, clears the unacked count and records who', () => {
    const a = new AckStore();
    expect(a.ack([item('X'), item('Y')], 'instructor', 500)).toBe(2);
    const m = a.apply([item('X'), item('Y')]);
    expect(m.count).toBe(2); expect(m.unacked).toBe(0); expect(m.ackedBy).toBe('instructor'); expect(m.ackedAtMs).toBe(500);
    expect(m.items.every((i) => i.acked)).toBe(true);
  });
  it('keeps the acknowledging seat until the last acknowledged violation clears', () => {
    const a = new AckStore();
    a.ack([item('X'), item('Y')], 'operator', 100, 'EPS');
    const remaining = a.apply([item('Y'), item('Z')]);
    expect(remaining).toMatchObject({ unacked: 1, ackedBy: 'operator', ackedAt: 'EPS', ackedAtMs: 100 });
    expect(a.apply([item('Z')])).toMatchObject({ unacked: 1, ackedBy: null, ackedAt: null, ackedAtMs: null });
  });

  it('requires fresh acknowledgement when a caution escalates', () => {
    const a = new AckStore();
    a.ack([item('X')], 'operator', 100);
    expect(a.apply([item('X')]).ackedAt).toBe('FLIGHT');
    const warning = [item('X', 'warning')];
    expect(a.apply(warning)).toMatchObject({ unacked: 1, ackedBy: null, ackedAt: null, ackedAtMs: null });
    expect(a.ack(warning, 'instructor', 200, 'COMMS')).toBe(1);
    expect(a.apply(warning)).toMatchObject({ unacked: 0, ackedBy: 'instructor', ackedAt: 'COMMS', ackedAtMs: 200 });
  });
  it('a second ack with nothing new changes nothing', () => {
    const a = new AckStore(); a.ack([item('X')], 'operator', 1);
    expect(a.ack([item('X')], 'instructor', 2)).toBe(0);
    expect(a.apply([item('X')]).ackedBy).toBe('operator');
  });
  it('a new violation re-arms while the acknowledged one stays acknowledged', () => {
    const a = new AckStore(); a.ack([item('X')], 'operator', 1);
    const m = a.apply([item('X'), item('Y')]);
    expect(m.unacked).toBe(1); expect(m.items.find((i) => i.mnemonic === 'X')!.acked).toBe(true); expect(m.items.find((i) => i.mnemonic === 'Y')!.acked).toBe(false);
  });
  it('a violation that clears and returns is unacknowledged again', () => {
    const a = new AckStore(); a.ack([item('X')], 'operator', 1);
    expect(a.apply([]).count).toBe(0);
    expect(a.apply([item('X')]).unacked).toBe(1);
  });
  it('caution worsening to warning re-arms; warning easing to caution stays acknowledged', () => {
    const a = new AckStore(); a.ack([item('X')], 'operator', 1);
    expect(a.apply([item('X', 'warning')]).unacked).toBe(1);
    const b = new AckStore(); b.ack([item('X', 'warning')], 'operator', 1);
    expect(b.apply([item('X', 'caution')]).unacked).toBe(0);
  });
});
