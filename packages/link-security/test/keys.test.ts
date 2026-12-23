import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { EpInitiator, EpRecipient, KeyFile, KeyStore, SaTable, SecurityError, applySecurity, cryptoSelfTest, exportSecretKeyFile, gcmOpen, gcmSeal, trainingKeyFile } from '../src';
import { hex, mission, seeded, tcHeader, unhex } from './helpers';

const FILE = JSON.parse(readFileSync(new URL('../src/link-keys.training.json', import.meta.url), 'utf8')) as { keys: { id: number; kind: string; state: string; hex: string }[] } & Record<string, unknown>;
const key = (n: number) => new Uint8Array(32).fill(n);
const code = (fn: () => unknown): string => {
  try { fn(); } catch (e) { return e instanceof SecurityError ? e.code : String(e); }
  return 'no error';
};

describe('GCM and the self-test', () => {
  it('gives back the text and refuses any changed bit', () => {
    const random = seeded(1);
    for (const n of [0, 1, 15, 16, 17, 500]) {
      const [k, iv, text, aad] = [random(32), random(12), random(n), random(20)];
      const { ciphertext, mac } = gcmSeal(k, iv, text, aad);
      expect(gcmOpen(k, iv, ciphertext, mac, aad)).toEqual(text);
      mac[n % 16] ^= 1;
      expect(gcmOpen(k, iv, ciphertext, mac, aad)).toBeNull();
      expect(gcmOpen(k, iv, ciphertext, mac.slice(0, 12), aad)).toBeNull();
    }
  });
  it('passes the self-test', () => expect(cryptoSelfTest()).toBe(true));
});

describe('KeyStore', () => {
  it('has only the transitions of the book', () => {
    const s = new KeyStore();
    s.put(128, key(1));
    expect(code(() => s.deactivate(128))).toBe('KEY_STATE');
    expect(code(() => s.destroy(128))).toBe('KEY_STATE');
    s.activate(128);
    expect(code(() => s.activate(128))).toBe('KEY_STATE');
    expect(code(() => s.destroy(128))).toBe('KEY_STATE');
    s.deactivate(128);
    expect(code(() => s.activate(128))).toBe('KEY_STATE');
    s.destroy(128);
    expect(s.list()).toEqual([{ id: 128, kind: 'session', state: 'destroyed', publicTraining: false }]);
    expect(code(() => s.activate(128))).toBe('KEY_STATE');
    expect(code(() => s.activate(129))).toBe('UNKNOWN_KEY');
  });
  it('wipes the bytes of a destroyed and of a replaced key', () => {
    const s = new KeyStore();
    let lent = new Uint8Array(0) as Uint8Array;
    const look = () => s.use(128, ['active'], (b) => { lent = b; });
    s.put(128, key(1), { state: 'active' });
    look(); s.put(128, key(2), { state: 'active' });
    expect(lent).toEqual(key(0));
    look(); s.deactivate(128); s.destroy(128);
    expect(lent).toEqual(key(0));
    expect(code(() => s.use(128, ['destroyed'], () => 0))).toBe('KEY_STATE');
  });
  it('sorts IDs into master and session keys and refuses doubles', () => {
    const s = new KeyStore();
    s.put(127, key(1)); s.put(128, key(2));
    expect(s.list().map((k) => k.kind)).toEqual(['master', 'session']);
    expect(code(() => s.put(129, key(2)))).toBe('DUPLICATE_KEY');
    expect(code(() => s.put(65536, key(3)))).toBe('BAD_KEY_ID');
    expect(code(() => s.put(130, new Uint8Array(16)))).toBe('BAD_KEY_ID');
  });
});

describe('key files', () => {
  const edit = (change: (f: typeof FILE) => void) => { const f = structuredClone(FILE); change(f); return () => KeyFile.parse(JSON.stringify(f)); };
  it('has the public training keys 1 and 128 to 133, all different and marked as public', () => {
    const file = trainingKeyFile();
    expect(file.ids).toEqual([1, 128, 129, 130, 131, 132, 133]);
    expect(file.publicTraining).toBe(true);
    expect(FILE.notice).toMatch(/not secret and protect nothing/);
    expect(new Set(FILE.keys.map((k) => k.hex)).size).toBe(7);
    expect(KeyStore.fromFile(file).list().every((k) => k.publicTraining && k.state === 'active')).toBe(true);
  });
  it('refuses malformed files without quoting them', () => {
    const bad = [
      edit((f) => { f.format = 'x'; }), edit((f) => { f.version = 2; }), edit((f) => { delete f.publicTraining; }), edit((f) => { delete f.notice; }),
      edit((f) => { f.keys = []; }), edit((f) => { f.keys[1].id = 1; }), edit((f) => { f.keys[1].kind = 'master'; }), edit((f) => { f.keys[1].state = 'destroyed'; }),
      edit((f) => { f.keys[1].hex = f.keys[1].hex.slice(2); }), edit((f) => { f.keys[1].hex = f.keys[2].hex; }), edit((f) => { f.keys[1].id = -1; }), edit((f) => { f.keys[2].id = 128; }),
      () => KeyFile.parse(FILE.keys[0].hex), () => KeyFile.parse(null), () => KeyFile.parse([]),
    ];
    for (const fn of bad) {
      expect(code(fn)).toBe('BAD_KEY_FILE');
      try { fn(); } catch (e) { expect(FILE.keys.some((k) => String(e).includes(k.hex.slice(0, 16)))).toBe(false); }
    }
  });
  it('exports to a file that loads again and keeps which keys are public', () => {
    const s = KeyStore.fromFile(trainingKeyFile());
    s.put(140, key(7)); s.deactivate(133); s.destroy(133);
    const back = KeyStore.fromFile(KeyFile.parse(exportSecretKeyFile(s)));
    expect(back.list()).toEqual(s.list().filter((k) => k.state !== 'destroyed'));
    expect(back.use(140, ['pre-active'], hex)).toBe(hex(key(7)));
  });
});

describe('no key bytes come out', () => {
  it('in JSON, in console output or in errors of any object', () => {
    const sas = mission('ground');
    const ground = new EpInitiator(sas, { random: seeded(3) });
    const craft = new EpRecipient(mission('craft'));
    craft.receive(ground.otar(1, [140]), 2);
    const secrets = [...FILE.keys.map((k) => k.hex), sas.keys.use(140, ['pre-active'], hex)];
    sas.keys.deactivate(133); sas.keys.destroy(133);
    const saved = mission('craft').snapshot({ reserve: 5 });
    const wrong = { ...saved, keyUse: saved.keyUse.map((u) => ({ ...u, fingerprint: '0'.repeat(64) })) };
    const digests = [...saved.keyUse.map((u) => u.fingerprint), ...sas.keys.retiredDigests()];
    expect(digests).toHaveLength(7);
    const errors: unknown[] = [];
    for (const fn of [
      () => sas.keys.put(200, unhex(FILE.keys[1].hex)), () => sas.keys.put(200, unhex(FILE.keys[1].hex).slice(1)), () => sas.keys.use(1, ['destroyed'], () => 0),
      () => sas.rekey(11, { keyId: 128 }), () => sas.keys.put(201, unhex(FILE.keys[6].hex)), () => SaTable.restore(wrong, KeyStore.fromFile(trainingKeyFile())), () => ground.otar(128, [150]), () => new EpInitiator(sas, { random: () => unhex(FILE.keys[1].hex) }).otar(1, [151]),
      () => applySecurity(sas, { link: 'tc', primaryHeader: tcHeader(9), data: key(1) }),
    ]) try { fn(); } catch (e) { errors.push(e); }
    expect(errors).toHaveLength(9);
    const snapshots = [saved, sas.snapshot({ reserve: 5 })];
    for (const o of [sas, sas.keys, ground, craft, craft.monitor, trainingKeyFile(), ...snapshots, sas.list(), ...errors]) {
      const shown = JSON.stringify(o) + inspect(o, { depth: 9, showHidden: false }) + String(o) + (o instanceof Error ? o.stack : '');
      for (const s of secrets) {
        expect(shown.toLowerCase()).not.toContain(s.slice(0, 12));
        expect(shown).not.toContain(Buffer.from(unhex(s)).toString('base64').slice(0, 12));
        expect(shown.replace(/\s/g, '')).not.toContain([...unhex(s)].slice(0, 6).join(','));
      }
      // Digests are in the snapshot and nowhere else.
      if (!snapshots.includes(o as never)) for (const d of digests) expect(shown).not.toContain(d.slice(0, 12));
    }
  });
});
