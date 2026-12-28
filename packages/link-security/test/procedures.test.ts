import { describe, expect, it } from 'vitest';
import { EpInitiator, EpRecipient, LogTag, SecurityError, applySecurity, decodeEp, decodeFsr, encodeEp, encodeFsr, isFsr, processSecurity, type EpCommand, type EpPdu } from '../src';
import { epPdus } from './vectors';
import { hex, mission, seeded, tc, tcHeader, tm, tmHeader, unhex } from './helpers';

it('fits the maximum SPI in a four-octet report and rejects extra octets', () => {
  const report = { alarm: false, badSequence: false, badMac: false, badSa: false, lastSpi: 0xffff, lastSequence: 7 };
  const bytes = encodeFsr(report);
  expect(bytes).toEqual(Uint8Array.of(0xc0, 0xff, 0xff, 7));
  expect(isFsr(bytes)).toBe(true);
  expect(isFsr(Uint8Array.of(...bytes, 0))).toBe(false);
  expect(() => encodeFsr({ ...report, lastSpi: 0x10000 })).toThrow(RangeError);
});

const VIA = 2;
const pair = () => ({ ground: new EpInitiator(mission('ground'), { random: seeded(21) }), craft: new EpRecipient(mission('craft'), { random: seeded(22), mustWork: [tc(1, 0)] }) });
const code = (fn: () => unknown): string => {
  try { fn(); } catch (e) { return e instanceof SecurityError ? e.code : String(e); }
  return 'no error';
};
const refused = (craft: EpRecipient, pdu: Uint8Array) => { const r = craft.receive(pdu, VIA); return r.done ? 'done' : r.code; };

describe('EP PDU decoder', () => {
  it('refuses every cut or longer PDU, reserved tags and wrong lengths', () => {
    for (const { name, pdu } of epPdus()) {
      const bytes = encodeEp(pdu);
      for (let n = 0; n < bytes.length; n++) expect(() => decodeEp(bytes.subarray(0, n)), `${name} ${n}`).toThrow(SecurityError);
      expect(() => decodeEp(unhex(`${hex(bytes)}00`)), name).toThrow(SecurityError);
      // Cut with a length field that agrees: only lists have a shorter valid form, and none here does.
      for (let n = 3; n < bytes.length; n++) {
        const cut = bytes.slice(0, n);
        cut[1] = ((n - 3) * 8) >> 8; cut[2] = ((n - 3) * 8) & 0xff;
        let again: EpPdu | null = null;
        try { again = decodeEp(cut); } catch (e) { expect(e).toBeInstanceOf(SecurityError); }
        if (again) expect(hex(encodeEp(again))).toBe(hex(cut));
      }
    }
    expect(code(() => decodeEp(unhex('710000')))).toBe('UNSUPPORTED');
    expect(code(() => decodeEp(unhex('3f0000')))).toBe('UNSUPPORTED');
    expect(code(() => decodeEp(unhex('810000')))).toBe('UNSUPPORTED');
    expect(code(() => decodeEp(unhex('02000f008c')))).toBe('MALFORMED');
  });
  it('holds the baseline limits of annex D', () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => 200 + i);
    expect(encodeEp({ kind: 'activate-keys', keyIds: ids(16) })).toHaveLength(35);
    expect(code(() => encodeEp({ kind: 'activate-keys', keyIds: ids(17) }))).toBe('MALFORMED');
    expect(code(() => encodeEp({ kind: 'activate-keys', keyIds: [] }))).toBe('MALFORMED');
    const { ground } = pair();
    const otar = ground.otar(1, ids(28));
    expect(otar.length).toBeLessThanOrEqual(995);
    expect((otar[1] << 8) | otar[2]).toBe(28 * 272 + 240);
    expect(() => ground.otar(1, ids(29))).toThrow(RangeError);
    const challenge = new Uint8Array(16);
    expect(encodeEp({ kind: 'verify-keys', keys: ids(21).map((keyId) => ({ keyId, challenge })) })).toHaveLength(3 + 21 * 18);
    expect(code(() => encodeEp({ kind: 'verify-keys', keys: ids(22).map((keyId) => ({ keyId, challenge })) }))).toBe('MALFORMED');
  });
  it('never throws anything but SecurityError on random octets, and the craft goes on', () => {
    const random = seeded(33);
    const { craft } = pair();
    const tags = epPdus().map(({ pdu }) => encodeEp(pdu)[0]);
    for (let i = 0; i < 4000; i++) {
      const n = random(1)[0] % 60;
      const pdu = unhex(`${hex(Uint8Array.of(tags[i % tags.length], (n * 8) >> 8, (n * 8) & 0xff))}${hex(random(n))}`);
      craft.receive(pdu, VIA);
    }
    expect(craft.log).toHaveLength(64);
  });
});

describe('key procedures', () => {
  it('moves, activates and proves new keys', () => {
    const { ground, craft } = pair();
    const pdu = ground.otar(1, [140, 141]);
    expect(refused(craft, pdu)).toBe('done');
    const bytes = (e: EpInitiator | EpRecipient, id: number) => e.keys.use(id, ['pre-active', 'active'], hex);
    expect([140, 141].map((id) => bytes(craft, id))).toEqual([140, 141].map((id) => bytes(ground, id)));
    expect(hex(pdu)).not.toContain(bytes(ground, 140));
    expect(craft.keys.state(140)).toBe('pre-active');
    expect(code(() => ground.verifyKeys([140]))).toBe('KEY_STATE');
    craft.receive(ground.send({ kind: 'activate-keys', keyIds: [140, 141] }), VIA);
    const out = craft.receive(ground.verifyKeys([140, 141]), VIA);
    if (!out.done || !out.reply) throw new Error('no reply');
    // The IV of a reply has its first bit set, which no frame IV has.
    expect(out.reply[5] & 0x80).toBe(0x80);
    expect(ground.receive(out.reply)).toEqual({ kind: 'verify-keys-reply', keys: [{ keyId: 140, ok: true }, { keyId: 141, ok: true }] });
    expect(code(() => ground.receive(out.reply!))).toBe('UNEXPECTED_REPLY');
  });
  it('makes a pre-active master key active on first use, on both sides', () => {
    const { ground, craft } = pair();
    for (const e of [ground, craft]) e.keys.put(2, new Uint8Array(32).fill(9));
    craft.receive(ground.otar(2, [140]), VIA);
    expect([ground.keys.state(2), craft.keys.state(2)]).toEqual(['active', 'active']);
    expect(code(() => ground.otar(128, [150]))).toBe('BAD_KEY_ID');
    expect(code(() => ground.otar(1, [5]))).toBe('BAD_KEY_ID');
    expect(code(() => ground.otar(1, [150, 150]))).toBe('BAD_KEY_ID');
  });
  it('shows a key that differs, and an old answer', () => {
    const { ground, craft } = pair();
    craft.receive(ground.otar(1, [140]), VIA);
    ground.keys.put(140, new Uint8Array(32).fill(1));
    craft.receive(ground.send({ kind: 'activate-keys', keyIds: [140] }), VIA);
    const answer = (ids: number[]) => { const r = craft.receive(ground.verifyKeys(ids), VIA); if (!r.done) throw new Error(r.reason); return r.reply!; };
    expect(ground.receive(answer([140, 128]))).toMatchObject({ keys: [{ keyId: 140, ok: false }, { keyId: 128, ok: true }] });
    const old = answer([128]);
    ground.verifyKeys([128]);
    expect(ground.receive(old)).toMatchObject({ keys: [{ keyId: 128, ok: false }] });
  });
  it('refuses forged OTAR and OTAR over an active or used key, and changes nothing', () => {
    const { ground, craft } = pair();
    const before = JSON.stringify([craft.keys, craft.sas]);
    const pdu = ground.otar(1, [140, 141]);
    for (const at of [3, 6, 20, pdu.length - 1]) { const bad = pdu.slice(); bad[at] ^= 1; expect(refused(craft, bad)).toMatch(/AUTHENTICATION|UNKNOWN_KEY|BAD_KEY_ID/); }
    expect(code(() => ground.otar(1, [128]))).toBe('KEY_STATE');
    ground.send({ kind: 'deactivate-keys', keyIds: [128] });
    expect(code(() => ground.otar(1, [128]))).toBe('KEY_IN_USE');
    expect(JSON.stringify([craft.keys, craft.sas])).toBe(before);
    expect(refused(craft, pdu)).toBe('done');
    expect(refused(craft, pdu)).toBe('DUPLICATE_KEY');
  });
  it('changes all keys of a list or none', () => {
    const { ground, craft } = pair();
    expect(refused(craft, encodeEp({ kind: 'deactivate-keys', keyIds: [128, 200] }))).toBe('UNKNOWN_KEY');
    expect(refused(craft, encodeEp({ kind: 'deactivate-keys', keyIds: [128, 128] }))).toBe('BAD_KEY_ID');
    expect(craft.keys.state(128)).toBe('active');
    expect(code(() => ground.send({ kind: 'activate-keys', keyIds: [128] }))).toBe('KEY_STATE');
  });
  it('lists and destroys keys (outside the baseline mode)', () => {
    const { ground, craft } = pair();
    craft.receive(ground.send({ kind: 'deactivate-keys', keyIds: [133] }), VIA);
    craft.receive(ground.send({ kind: 'destroy-keys', keyIds: [133] }), VIA);
    const out = craft.receive(ground.send({ kind: 'key-inventory', first: 132, last: 200 }), VIA);
    expect(out.done && ground.receive(out.reply!)).toEqual({ kind: 'key-inventory-reply', keys: [{ keyId: 132, state: 'active' }, { keyId: 133, state: 'destroyed' }] });
  });
});

describe('SA procedures', () => {
  it('changes the key of a TC channel without a gap', () => {
    const { ground, craft } = pair();
    const up = { link: 'tc', primaryHeader: tcHeader(0), segmentHeader: 0xc0 } as const;
    const send = () => {
      const r = processSecurity(craft.sas, { ...up, ...applySecurity(ground.sas, { ...up, data: Uint8Array.of(7) }) });
      expect(r.status).toBe('ok');
      return r.spi;
    };
    const run = (pdu: Uint8Array) => { const r = craft.receive(pdu, VIA); if (!r.done) throw new Error(r.reason); send(); return r.reply && ground.receive(r.reply); };
    const link = 'tc';
    expect(send()).toBe(1);
    run(ground.otar(1, [140]));
    run(ground.send({ kind: 'activate-keys', keyIds: [140] }));
    run(ground.verifyKeys([140]));
    run(ground.send({ kind: 'rekey-sa', link, spi: 11, keyId: 140, counter: 0n }));
    run(ground.send({ kind: 'start-sa', link, spi: 11, channels: [tc(0, 0)] }));
    expect(ground.confirmedOperational().has(11)).toBe(false);
    expect(run(ground.send({ kind: 'sa-status', link, spi: 11 }))).toEqual({ kind: 'sa-status-reply', spi: 11, status: 0b1011, state: 'operational' });
    expect(ground.confirmedOperational().has(11)).toBe(true);
    ground.sas.sendWith(tc(0, 0), 11);
    expect(send()).toBe(11);
    run(ground.send({ kind: 'stop-sa', link, spi: 1 }));
    run(ground.send({ kind: 'expire-sa', link, spi: 1 }));
    run(ground.send({ kind: 'deactivate-keys', keyIds: [128] }));
    expect(ground.craftState(1)).toBeNull();
    expect(craft.sas.list()).toEqual(ground.sas.list().map((s) => ({ ...s, counter: craft.sas.counter(s.spi).toString() })));
  });
  it('creates, keys, starts and removes a downlink SA', () => {
    const { ground, craft } = pair();
    craft.receive(ground.otar(1, [140]), VIA);
    const down = { link: 'tm', primaryHeader: tmHeader(2) } as const;
    const all: EpCommand[] = [
      { kind: 'activate-keys', keyIds: [140] }, { kind: 'create-sa', link: 'tm', spi: 40, counter: 0n, window: 1000 }, { kind: 'rekey-sa', link: 'tm', spi: 40, keyId: 140, counter: 5n },
      { kind: 'stop-sa', link: 'tm', spi: 19 }, { kind: 'start-sa', link: 'tm', spi: 40, channels: [tm(2)] },
    ];
    for (const c of all) expect(refused(craft, ground.send(c))).toBe('done');
    const r = processSecurity(ground.sas, { ...down, ...applySecurity(craft.sas, { ...down, data: Uint8Array.of(1) }) });
    expect(r).toMatchObject({ status: 'ok', spi: 40, counter: 6n });
    for (const kind of ['stop-sa', 'expire-sa', 'delete-sa'] as const) expect(refused(craft, ground.send({ kind, link: 'tm', spi: 40 }))).toBe('done');
    const status = craft.receive(ground.send({ kind: 'sa-status', link: 'tm', spi: 40 }), VIA);
    expect(status.done && ground.receive(status.reply!)).toMatchObject({ status: 4, state: 'null' });
  });
  it('sets and reads numbers and windows', () => {
    const { ground, craft } = pair();
    craft.receive(ground.send({ kind: 'set-arsn', link: 'tc', spi: 1, counter: 900n }), VIA);
    craft.receive(ground.send({ kind: 'set-arsn-window', link: 'tc', spi: 1, window: 3 }), VIA);
    const r = craft.receive(ground.send({ kind: 'read-arsn', link: 'tc', spi: 1 }), VIA);
    expect(r.done && ground.receive(r.reply!)).toMatchObject({ counter: 900n });
    expect(craft.sas.inWindow(1, 903n)).toBe(true);
    expect(craft.sas.inWindow(1, 904n)).toBe(false);
    craft.receive(ground.send({ kind: 'set-arsn', link: 'tm', spi: 17, counter: 900n }), VIA);
    expect(refused(craft, encodeEp({ kind: 'set-arsn', link: 'tm', spi: 17, counter: 899n }))).toBe('IV_REUSE');
  });
  it('keeps the last good SA of a kept channel from being replaced by a useless one', () => {
    const { craft } = pair();
    const link = 'tc';
    const run = (pdu: EpPdu) => refused(craft, encodeEp(pdu));
    const key = (id: number) => craft.keys.put(id, new Uint8Array(32).fill(id), { state: 'active' });
    const cycle = (spi: number, keyId: number, counter = 0n) => { run({ kind: 'expire-sa', link, spi }); expect(run({ kind: 'rekey-sa', link, spi, keyId, counter })).toBe('done'); };
    const start = (spi: number) => run({ kind: 'start-sa', link, spi, channels: [tc(1, 0)] });
    [140, 141, 142, 143].forEach(key);
    // The working SA, and standbys without a key, with a key, and started.
    const frozen = (spi: number) => {
      expect(run({ kind: 'set-arsn', link, spi, counter: 0xffff_ffffn })).toBe('NO_SA');
      expect(run({ kind: 'set-arsn-window', link, spi, window: 1 })).toBe('NO_SA');
    };
    frozen(4); frozen(14);
    cycle(14, 140); frozen(14);
    expect(start(14)).toBe('done'); frozen(14);
    expect(run({ kind: 'stop-sa', link, spi: 14 })).toBe('done');
    // A number near the end, from Rekey SA.
    run({ kind: 'expire-sa', link, spi: 14 });
    expect(run({ kind: 'rekey-sa', link, spi: 14, keyId: 141, counter: 0xffff_ffffn })).toBe('BAD_SEQUENCE');
    // A window of one, from Create SA.
    expect(run({ kind: 'create-sa', link, spi: 30, counter: 0n, window: 1 })).toBe('done');
    cycle(30, 142);
    expect(start(30)).toBe('NO_SA');
    // A number set while the SA served another channel. A rekey makes it good again.
    cycle(12, 143);
    expect(run({ kind: 'start-sa', link, spi: 12, channels: [tc(0, 5)] })).toBe('done');
    // The upper half of the range, on any SA.
    for (const counter of [1n << 31n, 0xffff_ffffn]) expect(run({ kind: 'set-arsn', link, spi: 12, counter })).toBe('BAD_SEQUENCE');
    expect(run({ kind: 'set-arsn', link, spi: 12, counter: 5000n })).toBe('done');
    expect(run({ kind: 'stop-sa', link, spi: 12 })).toBe('done');
    expect(start(12)).toBe('NO_SA');
    cycle(12, 143, 5000n);
    expect(run({ kind: 'stop-sa', link, spi: 4 })).toBe('NO_SA');
    expect(start(12)).toBe('done');
    expect(run({ kind: 'stop-sa', link, spi: 4 })).toBe('done');
    // Other links and channels stay free.
    expect(run({ kind: 'set-arsn', link: 'tm', spi: 17, counter: 5n })).toBe('done');
    expect(run({ kind: 'set-arsn', link, spi: 1, counter: 5n })).toBe('done');
  });
  it('refuses the bytes of a destroyed key in OTAR', () => {
    const old = new Uint8Array(32).fill(77);
    const { craft } = pair();
    const ground = new EpInitiator(mission('ground'), { random: (n) => (n === 32 ? old : seeded(5)(n)) });
    craft.keys.put(150, old, { state: 'active' }); craft.keys.deactivate(150); craft.keys.destroy(150);
    expect(refused(craft, ground.otar(1, [151]))).toBe('DUPLICATE_KEY');
    expect(craft.keys.has(151)).toBe(false);
  });
  it('refuses what does not fit the SA, and a loss of the last SA of a kept channel', () => {
    const { ground, craft } = pair();
    const no = (pdu: EpPdu) => refused(craft, encodeEp(pdu));
    expect(no({ kind: 'stop-sa', link: 'tm', spi: 1 })).toBe('SA_LINK');
    expect(no({ kind: 'stop-sa', link: 'tc', spi: 0 })).toBe('BAD_SPI');
    expect(no({ kind: 'read-arsn', link: 'tc', spi: 77 })).toBe('UNKNOWN_SA');
    expect(no({ kind: 'expire-sa', link: 'tc', spi: 1 })).toBe('SA_STATE');
    expect(no({ kind: 'stop-sa', link: 'tc', spi: 4 })).toBe('NO_SA');
    expect(no({ kind: 'deactivate-keys', keyIds: [130] })).toBe('NO_SA');
    expect(no({ kind: 'ping-reply' })).toBe('UNSUPPORTED');
    expect(no({ kind: 'set-arsn-window', link: 'tc', spi: 1, window: 0 })).toBe('BAD_WINDOW');
    const lost = ground.send({ kind: 'stop-sa', link: 'tc', spi: 1 });
    expect(code(() => ground.send({ kind: 'stop-sa', link: 'tc', spi: 1 }))).toBe('SA_STATE');
    expect(ground.send({ kind: 'stop-sa', link: 'tc', spi: 1 }, { repeat: true })).toEqual(lost);
  });
});

describe('monitoring and control', () => {
  it('needs a protected channel (355.1 section 4.3.1.1)', () => {
    const { ground, craft } = pair();
    expect(craft.receive(ground.send({ kind: 'ping' }), null)).toMatchObject({ done: false, code: 'UNPROTECTED' });
  });
  it('answers ping, self-test and the log, and resets the alarm', () => {
    const { ground, craft } = pair();
    const ask = (command: EpCommand) => { const r = craft.receive(ground.send(command), VIA); if (!r.done) throw new Error(r.reason); return r.reply && ground.receive(r.reply); };
    expect(ask({ kind: 'ping' })).toEqual({ kind: 'ping-reply' });
    expect(ask({ kind: 'self-test' })).toEqual({ kind: 'self-test-reply', ok: true });
    craft.noteFrame({ status: 'ok', spi: 1, counter: 1n });
    craft.noteFrame({ status: 'bad-mac', spi: 1, counter: 2n });
    craft.receive(unhex('3f0000'), VIA);
    expect(ask({ kind: 'log-status' })).toEqual({ kind: 'log-status-reply', events: 2, space: 62 });
    expect(ask({ kind: 'dump-log' })).toEqual({ kind: 'dump-log-reply', events: [{ tag: LogTag.badMac, spi: 1, number: 2 }, { tag: LogTag.procedureRefused, spi: 0, number: 0x3f }] });
    expect(ask({ kind: 'erase-log' })).toEqual({ kind: 'erase-log-reply', events: 0, space: 64 });
    expect(ask({ kind: 'dump-log' })).toEqual({ kind: 'dump-log-reply', events: [] });
    expect(decodeFsr(craft.fsr())).toMatchObject({ alarm: true, badMac: true });
    expect(ask({ kind: 'reset-alarm' })).toBeNull();
    expect(decodeFsr(craft.fsr()).alarm).toBe(false);
  });
  it('reports a failed self-test, and refuses replies that nobody asked for', () => {
    const { ground } = pair();
    const craft = new EpRecipient(mission('craft'), { selfTest: () => false });
    const r = craft.receive(ground.send({ kind: 'self-test' }), VIA);
    expect(r.done && ground.receive(r.reply!)).toEqual({ kind: 'self-test-reply', ok: false });
    expect(code(() => ground.receive(encodeEp({ kind: 'ping-reply' })))).toBe('UNEXPECTED_REPLY');
    expect(code(() => ground.receive(encodeEp({ kind: 'ping' })))).toBe('UNEXPECTED_REPLY');
  });
});
