import { describe, expect, it } from 'vitest';
import { DEFAULT_WINDOW, KeyFile, KeyStore, MAX_COUNTER, SaTable, SecurityError, applySecurity, exportSecretKeyFile, highestTcNumbers, leavesWithoutSa, processSecurity, resynchronize, trainingKeyFile, type SaSnapshot } from '../src';
import { PLAN, mission, seeded, single, tc, tcHeader, tm, tmHeader } from './helpers';

const code = (fn: () => unknown): string => {
  try { fn(); } catch (e) { return e instanceof SecurityError ? e.code : String(e); }
  return 'no error';
};
const key = (n: number) => new Uint8Array(32).fill(n);
const store = (...ids: number[]) => {
  const keys = new KeyStore();
  ids.forEach((id) => keys.put(id, key(id - 100), { state: 'active' }));
  return keys;
};
const data = Uint8Array.of(1, 2, 3);
const copyKeys = (t: SaTable) => KeyStore.fromFile(KeyFile.parse(exportSecretKeyFile(t.keys)));
const wire = (s: SaSnapshot) => JSON.parse(JSON.stringify(s)) as SaSnapshot;

describe('SA states', () => {
  it('has only the transitions of figure 5-11', () => {
    const t = new SaTable('ground', store(200));
    const actions = {
      create: () => t.create(5, { link: 'tc' }), rekey: () => t.rekey(5, { keyId: 200 }), start: () => t.start(5, [tc(0, 0)]),
      stop: () => t.stop(5), expire: () => t.expire(5), delete: () => t.delete(5),
    };
    const only = (...allowed: (keyof typeof actions)[]) => {
      for (const [name, fn] of Object.entries(actions)) if (!allowed.includes(name as keyof typeof actions)) expect(code(fn), name).toMatch(/^(SA_STATE|UNKNOWN_SA|SA_EXISTS)$/);
    };
    const status: number[] = [t.status(5)];
    const go = (name: keyof typeof actions) => { actions[name](); status.push(t.status(5)); };
    only('create'); go('create'); only('rekey', 'delete'); go('rekey'); only('start', 'expire'); go('start'); only('stop');
    go('stop'); go('expire'); go('delete'); only('create');
    expect(status).toEqual([0, 0b0001, 0b0110, 0b1011, 0b1110, 0b1001, 0b0100]);
  });
  it('refuses reserved SPIs, wrong channels and wrong windows', () => {
    const t = new SaTable('ground', store(200));
    expect([0, 65535, 65536, 1.5].map((spi) => code(() => t.create(spi, { link: 'tc' })))).toEqual(Array(4).fill('BAD_SPI'));
    expect(code(() => t.create(1, { link: 'tc', window: 0 }))).toBe('BAD_WINDOW');
    t.create(1, { link: 'tc' });
    t.rekey(1, { keyId: 200 });
    expect(code(() => t.start(1, []))).toBe('BAD_CHANNEL');
    expect(code(() => t.start(1, [tc(0, 0), tc(1, 0)]))).toBe('BAD_CHANNEL');
    expect(code(() => t.start(1, [tc(0, 0), tc(0, 0)]))).toBe('BAD_CHANNEL');
    expect(code(() => t.start(1, [tc(0, 64)]))).toBe('BAD_CHANNEL');
    expect(code(() => t.start(1, [tm(0)]))).toBe('SA_LINK');
    t.start(1, [tc(0, 0), tc(0, 1)]);
    expect(t.list()[0]).toMatchObject({ state: 'operational', window: 1024 });
  });
  it('has the window defaults and lets each SA have its own', () => {
    expect(DEFAULT_WINDOW).toEqual({ tc: 1024, tm: 1_048_576 });
    const t = mission('ground');
    t.setWindow(1, 7);
    expect(t.list().map((s) => [s.spi, s.window]).slice(0, 2)).toEqual([[1, 7], [2, 1024]]);
  });
  it('takes only an active session key that no other SA ever had', () => {
    const keys = store(200, 201);
    keys.put(5, key(5), { state: 'active' }); keys.put(202, key(6));
    const t = new SaTable('craft', keys);
    t.create(1, { link: 'tm' }); t.create(2, { link: 'tm' });
    expect(code(() => t.rekey(1, { keyId: 5 }))).toBe('BAD_KEY_ID');
    expect(code(() => t.rekey(1, { keyId: 202 }))).toBe('KEY_STATE');
    expect(code(() => t.rekey(1, { keyId: 203 }))).toBe('UNKNOWN_KEY');
    t.rekey(1, { keyId: 200, counter: 50n });
    expect(code(() => t.rekey(2, { keyId: 200, counter: 100n }))).toBe('KEY_IN_USE');
    t.expire(1);
    expect(code(() => t.rekey(2, { keyId: 200, counter: 100n }))).toBe('KEY_IN_USE');
    expect(code(() => t.rekey(1, { keyId: 200, counter: 49n }))).toBe('IV_REUSE');
    t.rekey(1, { keyId: 200, counter: 50n });
  });
});

describe('numbers', () => {
  it('stops at the end of the range and never starts over', () => {
    for (const link of ['tc', 'tm'] as const) {
      const t = single(link === 'tc' ? 'ground' : 'craft', link, key(1), { counter: MAX_COUNTER[link] - 1n });
      expect(t.takeNext(9)).toBe(MAX_COUNTER[link]);
      expect(code(() => t.takeNext(9))).toBe('SEQUENCE_EXHAUSTED');
      expect(t.counter(9)).toBe(MAX_COUNTER[link]);
    }
  });
  it('lets a TM number go forward only, and a TC number both ways', () => {
    const down = single('craft', 'tm', key(1), { counter: 100n });
    expect(code(() => down.setCounter(9, 99n))).toBe('IV_REUSE');
    down.setCounter(9, 200n);
    expect(down.takeNext(9)).toBe(201n);
    const up = single('craft', 'tc', key(1), { counter: 100n });
    up.setCounter(9, 5n);
    expect(up.counter(9)).toBe(5n);
    expect(code(() => up.setCounter(9, 1n << 32n))).toBe('BAD_SEQUENCE');
  });
  it('snapshots the exact next TC number, and a TM number ahead only on the side that sends', () => {
    const ground = mission('ground');
    const craft = mission('craft');
    for (let i = 0; i < 3; i++) {
      applySecurity(ground, { link: 'tc', primaryHeader: tcHeader(0), segmentHeader: 0xc0, data });
      const f = { link: 'tm', primaryHeader: tmHeader(0) } as const;
      processSecurity(ground, { ...f, ...applySecurity(craft, { ...f, data }) });
    }
    const next = (t: SaTable, reserve?: number) => Object.fromEntries(t.snapshot({ reserve }).sas.map((s) => [s.spi, s.next]));
    expect(next(ground, 4096)).toMatchObject({ 1: '4', 2: '1', 17: '4' });
    expect(next(craft, 4096)).toMatchObject({ 1: '1', 17: '4100', 18: '4097' });
    expect(craft.reserveLeft(17)).toBe(4096);
    applySecurity(craft, { link: 'tm', primaryHeader: tmHeader(0), data });
    expect([craft.reserveLeft(17), craft.reserveLeft(1), ground.reserveLeft(17)]).toEqual([4095, null, null]);
    expect(next(craft)).toMatchObject({ 17: '5' });
  });
  it('goes on after a restart without repeating an IV, and the ground still accepts it', () => {
    const ground = mission('ground');
    const craft = mission('craft');
    const f = { link: 'tm', primaryHeader: tmHeader(0) } as const;
    const saved = wire(craft.snapshot({ reserve: 4096 }));
    const used = new Set<bigint>();
    for (let i = 0; i < 4096; i++) used.add(craft.takeNext(17));
    expect(craft.reserveLeft(17)).toBe(0);
    const again = SaTable.restore(saved, copyKeys(craft));
    const sent = applySecurity(again, { ...f, data });
    expect(used.has(sent.counter)).toBe(false);
    expect(processSecurity(ground, { ...f, ...sent }).status).toBe('ok');
  });
  it('restores every state, also the counters of keys that lost their SA', () => {
    const craft = mission('craft');
    craft.create(20, { link: 'tm' }); craft.delete(20);
    craft.takeNext(18); craft.stop(18); craft.expire(18); craft.stop(4); craft.setWindow(2, 9);
    const back = SaTable.restore(wire(craft.snapshot()), copyKeys(craft));
    expect(back.list()).toEqual(craft.list());
    expect(back.snapshot()).toEqual(craft.snapshot());
    expect(back.status(20)).toBe(4);
    expect(code(() => back.rekey(18, { keyId: 132, counter: 0n }))).toBe('IV_REUSE');
    const broken = (change: (s: Record<string, any>) => void) => { const s = JSON.parse(JSON.stringify(craft.snapshot())); change(s); return code(() => SaTable.restore(s, copyKeys(craft))); };
    expect(broken((s) => { s.side = 'x'; })).toBe('MALFORMED');
    expect(broken((s) => { s.sas[0].next = '-1'; })).toBe('MALFORMED');
    expect(broken((s) => { s.sas[0].keyId = null; })).toBe('MALFORMED');
    expect(broken((s) => { s.sas[0].keyId = 999; })).toBe('UNKNOWN_KEY');
  });
});

describe('one sending SA on each channel', () => {
  it('stays with the first SA until the switch, and falls back when it stops', () => {
    const t = mission('ground');
    t.keys.put(140, key(9), { state: 'active' });
    t.rekey(11, { keyId: 140 });
    expect(code(() => t.sendWith(tc(0, 0), 11))).toBe('SA_STATE');
    t.start(11, [tc(0, 0)]);
    expect(t.sendingSa(tc(0, 0))).toBe(1);
    t.sendWith(tc(0, 0), 11);
    expect(SaTable.restore(t.snapshot(), copyKeys(t)).sendingSa(tc(0, 0))).toBe(11);
    t.stop(11);
    expect(t.sendingSa(tc(0, 0))).toBe(1);
    t.stop(1);
    expect(t.sendingSa(tc(0, 0))).toBeNull();
    expect(code(() => t.sendWith(tm(0), 17))).toBe('SA_LINK');
  });
});

describe('leavesWithoutSa', () => {
  it('sees a stop or a key deactivation that takes the last working SA', () => {
    const t = mission('ground');
    const ask = (action: Parameters<typeof leavesWithoutSa>[3], confirmed?: Set<number>) => leavesWithoutSa(t.list(), t.keys.list(), tc(1, 0), action, confirmed);
    expect(ask({ do: 'stop', spi: 4 })).toBe(true);
    expect(ask({ do: 'stop', spi: 1 })).toBe(false);
    expect(ask({ do: 'deactivate-keys', keyIds: [129, 130] })).toBe(true);
    expect(ask({ do: 'deactivate-keys', keyIds: [129] })).toBe(false);
    t.keys.put(140, key(9), { state: 'active' });
    t.rekey(14, { keyId: 140 }); t.start(14, [tc(1, 0)]);
    expect(ask({ do: 'stop', spi: 4 })).toBe(false);
    expect(ask({ do: 'deactivate-keys', keyIds: [130, 140] })).toBe(true);
    // The craft has not confirmed SA 14.
    expect(ask({ do: 'stop', spi: 4 }, new Set([1, 4]))).toBe(true);
    expect(t.list().filter((s) => s.state === 'operational')).toHaveLength(7);
    t.stop(4); t.stop(14);
    expect(ask({ do: 'expire', spi: 4 })).toBe(false);
  });
});

describe('resynchronize', () => {
  it('moves TC numbers past the highest known one and gives TM new keys', () => {
    const ground = mission('ground');
    const craft = mission('craft');
    const up = { link: 'tc', primaryHeader: tcHeader(0), segmentHeader: 0xc0 } as const;
    const old = Array.from({ length: 20 }, () => applySecurity(ground, { ...up, data }));
    processSecurity(craft, { ...up, ...old[4] });
    // SA 1 is gone from the ground's table, but its numbers are still known.
    ground.stop(1); ground.expire(1); ground.delete(1);
    const highestTc = highestTcNumbers(ground.snapshot(), craft.snapshot());
    expect(highestTc.get(1)).toBe(20n);
    const next = resynchronize({ file: trainingKeyFile(), plan: PLAN, highestTc, margin: 10, oldKeys: [ground.keys, craft.keys], random: seeded(8) });
    expect(next.ground.counter(1)).toBe(30n);
    for (const f of old) expect(processSecurity(next.craft, { ...up, ...f }).status).toBe('bad-sequence');
    expect(processSecurity(next.craft, { ...up, ...applySecurity(next.ground, { ...up, data }) }).status).toBe('ok');
    const bytes = (t: SaTable, id: number) => t.keys.use(id, ['active'], (b) => b.slice());
    for (const id of [131, 132, 133]) {
      expect(bytes(next.craft, id)).toEqual(bytes(next.ground, id));
      expect(bytes(next.craft, id)).not.toEqual(bytes(craft, id));
    }
    expect(bytes(next.craft, 128)).toEqual(bytes(craft, 128));
    expect(next.ground.keys.list().filter((k) => k.publicTraining).map((k) => k.id)).toEqual([1, 128, 129, 130]);
    const down = { link: 'tm', primaryHeader: tmHeader(0) } as const;
    expect(processSecurity(next.ground, { ...down, ...applySecurity(craft, { ...down, data }) }).status).toBe('bad-mac');
    expect(processSecurity(next.ground, { ...down, ...applySecurity(next.craft, { ...down, data }) }).status).toBe('ok');
  });
  it('refuses a random source that brings an old TM key back', () => {
    const args = { file: trainingKeyFile(), plan: PLAN, highestTc: new Map<number, bigint>() };
    const first = resynchronize({ ...args, random: seeded(8) });
    const again = resynchronize({ ...args, random: seeded(9), oldKeys: [first.craft.keys] });
    const repeat = first.craft.keys.use(131, ['active'], (b) => b.slice());
    expect(code(() => resynchronize({ ...args, random: () => repeat, oldKeys: [again.craft.keys, first.craft.keys] }))).toBe('DUPLICATE_KEY');
    expect(code(() => resynchronize({ ...args, highestTc: new Map([[1, MAX_COUNTER.tc]]) }))).toBe('SEQUENCE_EXHAUSTED');
  });
});
