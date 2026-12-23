import { describe, expect, it } from 'vitest';
import { DEFAULT_WINDOW, KeyFile, KeyStore, MAX_COUNTER, SaTable, SecurityError, applySecurity, exportSecretKeyFile, highestTcNumbers, leavesWithoutSa, processSecurity, provision, resynchronize, trainingKeyFile, type SaSnapshot } from '../src';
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
    // A smaller reserve does not take numbers back.
    expect(next(craft, 0)).toMatchObject({ 17: '4100' });
    expect(() => craft.snapshot()).toThrow(/needs a reserve/);
    expect(ground.snapshot().sas).toHaveLength(PLAN.length);
  });
  it('goes on after a restart without repeating an IV, and the ground still accepts it', () => {
    const ground = mission('ground');
    const craft = mission('craft');
    const f = { link: 'tm', primaryHeader: tmHeader(0) } as const;
    const saved = wire(craft.snapshot({ reserve: 4096 }));
    const used = new Set<bigint>();
    for (let i = 0; i < 4096; i++) used.add(craft.takeNext(17));
    expect(craft.reserveLeft(17)).toBe(0);
    expect(code(() => craft.takeNext(17))).toBe('RESERVE_USED');
    const again = SaTable.restore(saved, copyKeys(craft));
    // The old snapshot covers no more numbers, so a second crash cannot repeat one either.
    expect(code(() => again.takeNext(17))).toBe('RESERVE_USED');
    again.snapshot({ reserve: 10 });
    const sent = applySecurity(again, { ...f, data });
    expect(used.has(sent.counter)).toBe(false);
    expect(processSecurity(ground, { ...f, ...sent }).status).toBe('ok');
  });
  it('restores every state, also the counters of keys that lost their SA', () => {
    const craft = mission('craft');
    craft.create(20, { link: 'tm' }); craft.delete(20);
    craft.takeNext(18); craft.stop(18); craft.expire(18); craft.stop(4); craft.setWindow(2, 9);
    const back = SaTable.restore(wire(craft.snapshot({ reserve: 0 })), copyKeys(craft));
    expect(back.list()).toEqual(craft.list());
    expect(back.snapshot({ reserve: 0 })).toEqual(craft.snapshot({ reserve: 0 }));
    expect(back.status(20)).toBe(4);
    expect(code(() => back.rekey(18, { keyId: 132, counter: 0n }))).toBe('IV_REUSE');
    const broken = (change: (s: Record<string, any>) => void) => { const s = JSON.parse(JSON.stringify(craft.snapshot({ reserve: 0 }))); change(s); return code(() => SaTable.restore(s, copyKeys(craft))); };
    expect(broken((s) => { s.side = 'x'; })).toBe('MALFORMED');
    expect(broken((s) => { s.sas[0].next = '-1'; })).toBe('MALFORMED');
    expect(broken((s) => { s.sas[0].keyId = null; })).toBe('MALFORMED');
    expect(broken((s) => { s.sas[0].keyId = 999; })).toBe('UNKNOWN_KEY');
    expect(broken((s) => { s.version = 1; })).toBe('MALFORMED');
    expect(broken((s) => { delete s.keyUse[0].fingerprint; })).toBe('MALFORMED');
    expect(broken((s) => { s.keyUse.shift(); })).toBe('MALFORMED');
  });
});

describe('restarts never repeat a number', () => {
  it('stops at the reserve instead of passing it', () => {
    const t = single('craft', 'tm', key(1));
    expect(t.reserveLeft(9)).toBeNull();
    const saved = wire(t.snapshot({ reserve: 5 }));
    const sent = Array.from({ length: 5 }, () => t.takeNext(9));
    expect(sent).toEqual([1n, 2n, 3n, 4n, 5n]);
    for (let i = 0; i < 5; i++) expect(code(() => t.takeNext(9))).toBe('RESERVE_USED');
    const back = SaTable.restore(saved, copyKeys(t));
    back.snapshot({ reserve: 1 });
    expect(back.takeNext(9)).toBe(6n);
  });
  it('asks for a snapshot after a rekey and after a jump past the reserve', () => {
    const t = single('craft', 'tm', key(1));
    t.snapshot({ reserve: 5 });
    t.setCounter(9, 100n);
    expect(code(() => t.takeNext(9))).toBe('RESERVE_USED');
    t.snapshot({ reserve: 5 });
    expect(t.takeNext(9)).toBe(101n);
    t.keys.put(201, key(2), { state: 'active' });
    t.stop(9); t.expire(9); t.rekey(9, { keyId: 201 }); t.start(9, [tm(0)]);
    expect(t.reserveLeft(9)).toBe(0);
    expect(code(() => t.takeNext(9))).toBe('RESERVE_USED');
    // An SA that is made again under the old SPI meets the bound of the old key.
    t.stop(9); t.expire(9); t.delete(9);
    const saved = wire(t.snapshot({ reserve: 5 }));
    t.create(9, { link: 'tm' }); t.rekey(9, { keyId: 200, counter: 200n }); t.start(9, [tm(0)]);
    expect(code(() => t.takeNext(9))).toBe('RESERVE_USED');
    expect(saved.keyUse.map((k) => [k.keyId, k.next])).toEqual([[200, '106'], [201, '1']]);
  });
  it('never repeats a (key, number) pair in a random run of sends, saves, crashes and key changes', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const random = seeded(seed);
      const pick = (n: number) => ((random(1)[0] << 8) | random(1)[0]) % n;
      const seen = new Set<string>();
      let t = single('craft', 'tm', random(32));
      let disk = { sas: wire(t.snapshot({ reserve: pick(8) })), file: exportSecretKeyFile(t.keys) };
      let crashes = 0;
      for (let step = 0; step < 1500; step++) {
        const what = pick(20);
        if (what < 12) {
          try {
            const n = t.takeNext(9);
            const pair = `${t.keys.fingerprint(t.list()[0].keyId!)} ${n}`;
            expect(seen.has(pair), `seed ${seed} step ${step}`).toBe(false);
            seen.add(pair);
          } catch (e) { if (!(e instanceof SecurityError) || e.code !== 'RESERVE_USED') throw e; }
        } else if (what < 16) disk = { sas: wire(t.snapshot({ reserve: pick(8) })), file: exportSecretKeyFile(t.keys) };
        else if (what < 18) { t = SaTable.restore(disk.sas, KeyStore.fromFile(KeyFile.parse(disk.file))); crashes++; }
        else if (what === 18) t.setCounter(9, t.counter(9) + BigInt(pick(5)));
        else {
          // Also back to an old key, which has to go on from its highest number.
          const id = 200 + pick(3);
          if (!t.keys.has(id)) t.keys.put(id, random(32), { state: 'active' });
          t.stop(9); t.expire(9); t.rekey(9, { keyId: id, counter: t.keys.usage(id)?.highest ?? 0n }); t.start(9, [tm(0)]);
        }
      }
      expect(seen.size).toBeGreaterThan(200);
      expect(crashes).toBeGreaterThan(50);
    }
  });
  it('refuses a key file that is not the one of the snapshot', () => {
    const craft = mission('craft');
    applySecurity(craft, { link: 'tm', primaryHeader: tmHeader(0), data });
    const saved = wire(craft.snapshot({ reserve: 9 }));
    const other = (change: (k: { id: number; hex: string }[]) => void) => {
      const f = JSON.parse(exportSecretKeyFile(craft.keys)) as { keys: { id: number; hex: string }[] };
      change(f.keys);
      return KeyStore.fromFile(KeyFile.parse(f));
    };
    const at = (k: { id: number }[], id: number) => k.findIndex((x) => x.id === id);
    expect(code(() => SaTable.restore(saved, other((k) => { k[at(k, 131)].hex = 'ab'.repeat(32); })))).toBe('KEY_MISMATCH');
    expect(code(() => SaTable.restore(saved, other((k) => { const [a, b] = [k[at(k, 131)], k[at(k, 132)]]; [a.hex, b.hex] = [b.hex, a.hex]; })))).toBe('KEY_MISMATCH');
    expect(code(() => SaTable.restore(saved, other((k) => { k.splice(at(k, 131), 1); })))).toBe('KEY_MISMATCH');
    expect(code(() => SaTable.restore(saved, other(() => undefined)))).toBe('no error');
  });
  it('keeps out destroyed keys and replaced used keys, also after a restart', () => {
    const craft = mission('craft');
    const old = [131, 132].map((id) => craft.keys.use(id, ['active'], (b) => b.slice()));
    const file = exportSecretKeyFile(craft.keys);
    craft.keys.deactivate(131); craft.keys.destroy(131);
    craft.stop(18); craft.expire(18);
    craft.keys.put(132, key(9), { state: 'active' });
    // SA 17 still holds the destroyed key, and comes back like that.
    const saved = wire(craft.snapshot({ reserve: 0 }));
    const back = SaTable.restore(saved, copyKeys(craft));
    expect(back.keys.state(131)).toBe('destroyed');
    expect(back.list()).toEqual(craft.list());
    for (const t of [craft, back]) for (const bytes of old) for (const id of [131, 300]) expect(code(() => t.keys.put(id, bytes))).toBe('DUPLICATE_KEY');
    expect(code(() => SaTable.restore(saved, KeyStore.fromFile(KeyFile.parse(file))))).toBe('KEY_MISMATCH');
    // A key that was never used may come back.
    craft.keys.put(400, key(11)); craft.keys.put(400, key(12)); craft.keys.put(401, key(11));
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
  const bytes = (t: SaTable, id: number) => t.keys.use(id, ['active'], (b) => b.slice());
  const up = { link: 'tc', primaryHeader: tcHeader(0), segmentHeader: 0xc0 } as const, down = { link: 'tm', primaryHeader: tmHeader(0) } as const;

  it('gives every SA a new key and starts all numbers again', () => {
    const ground = mission('ground'), craft = mission('craft');
    const old = Array.from({ length: 20 }, () => applySecurity(ground, { ...up, data }));
    expect(highestTcNumbers(ground.snapshot(), craft.snapshot({ reserve: 8 })).get(1)).toBe(20n);
    const next = resynchronize({ file: trainingKeyFile(), plan: PLAN, oldKeys: [ground.keys, craft.keys], random: seeded(8) });
    for (const table of [next.ground, next.craft]) expect(PLAN.map((p) => table.counter(p.spi))).toEqual(PLAN.map(() => 0n));
    for (const f of old) expect(processSecurity(next.craft, { ...up, ...f }).status).toBe('bad-mac');
    expect(processSecurity(next.craft, { ...up, ...applySecurity(next.ground, { ...up, data }) }).status).toBe('ok');
    for (const id of [128, 129, 130, 131, 132, 133]) {
      expect(bytes(next.craft, id)).toEqual(bytes(next.ground, id));
      expect(bytes(next.craft, id)).not.toEqual(bytes(craft, id));
    }
    expect(next.ground.keys.list().filter((k) => k.publicTraining).map((k) => k.id)).toEqual([1]);
    expect(processSecurity(next.ground, { ...down, ...applySecurity(craft, { ...down, data }) }).status).toBe('bad-mac');
    expect(processSecurity(next.ground, { ...down, ...applySecurity(next.craft, { ...down, data }) }).status).toBe('ok');
  });
  it('repairs an SA whose numbers are used up', () => {
    const ground = mission('ground');
    ground.setCounter(4, MAX_COUNTER.tc);
    expect(code(() => ground.takeNext(4))).toBe('SEQUENCE_EXHAUSTED');
    expect(resynchronize({ file: trainingKeyFile(), plan: PLAN, oldKeys: [ground.keys], random: seeded(8) }).ground.takeNext(4)).toBe(1n);
  });
  it('keeps the retired keys and retires all session keys of the old stores', () => {
    const file = trainingKeyFile(), random = seeded(8), first = provision('ground', file, PLAN);
    const digestOf = (id: number) => first.keys.fingerprint(id);
    const old = [128, 131].map(digestOf);
    for (const id of [128, 131]) first.keys.put(id, random(32), { state: 'active' });
    const replaced = [128, 129, 131].map(digestOf), master = digestOf(1);
    const next = resynchronize({ file, plan: PLAN, oldKeys: [first.keys], random });
    for (const table of [next.ground, next.craft]) {
      expect(table.keys.retiredDigests()).toEqual(expect.arrayContaining([...old, ...replaced]));
      expect(table.keys.retiredDigests()).not.toContain(master);
    }
    // A second resynchronization still knows them, and a snapshot can be restored with its own keys.
    const again = resynchronize({ file, plan: PLAN, oldKeys: [next.ground.keys], random });
    expect(again.ground.keys.retiredDigests()).toEqual(expect.arrayContaining([...old, ...replaced]));
    const saved = KeyStore.fromFile(KeyFile.parse(exportSecretKeyFile(again.ground.keys)));
    expect(SaTable.restore(again.ground.snapshot(), saved).keys.retiredDigests().sort()).toEqual(again.ground.keys.retiredDigests().sort());
  });
  it('refuses a random source that brings an old key back', () => {
    const args = { file: trainingKeyFile(), plan: PLAN };
    const first = resynchronize({ ...args, random: seeded(8) });
    const again = resynchronize({ ...args, random: seeded(9), oldKeys: [first.craft.keys] });
    for (const id of [128, 131]) {
      const repeat = bytes(first.craft, id);
      expect(code(() => resynchronize({ ...args, random: () => repeat, oldKeys: [again.craft.keys, first.craft.keys] }))).toBe('DUPLICATE_KEY');
    }
  });
});
