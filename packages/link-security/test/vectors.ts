// Builds vectors/security.json. The Kotlin craft is tested with that file, so every case has all its inputs.
// To write the file again: KLGS_WRITE_VECTORS=1 npx vitest run packages/link-security/test/vectors.test.ts
import {
  EpInitiator, EpRecipient, KeyStore, SaTable, aesCmac, applySecurity, cmacSubkeys, encodeEp, encodeFsr, gcmSeal, maskedHeader, processSecurity, trainingKeyFileFor,
  type EpCommand, type EpPdu, type FrameSecurityReport,
} from '../src';
import { hex, seeded, single, tc, tcHeader, tm, tmHeader, unhex } from './helpers';

const NIST_KEY = '603deb1015ca71be2b73aef0857d77811f352c073b6108d72d9810a30914dff4';
const NIST_TEXT = '6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e5130c81c46a35ce411e5fbc1191a0a52eff69f2445df4f9b17ad2b417be66c3710';
const GCM_KEY = 'feffe9928665731c6d6a8f9467308308'.repeat(2);
const GCM_TEXT = 'd9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39';
const TC_KEY = '101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f';
const TM_KEY = '303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f';
const MASTER_KEY = '505152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f';

/** PDU fields as JSON: octets in hex, big integers in decimal. */
export const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (_k, x: unknown) => (x instanceof Uint8Array ? hex(x) : typeof x === 'bigint' ? String(x) : x)));

function cmacCases(): unknown[] {
  const { k1, k2 } = cmacSubkeys(unhex(NIST_KEY));
  const nist = [0, 16, 40, 64].map((n) => {
    const message = NIST_TEXT.slice(0, n * 2);
    return { name: `cmac-nist-${n}`, source: `published: NIST SP 800-38B AES-256 examples, message of ${n} octets`, key: NIST_KEY, message, mac: hex(aesCmac(unhex(NIST_KEY), unhex(message))) };
  });
  const own = [1, 15, 17, 255].map((n) => {
    const message = seeded(n)(n);
    return { name: `cmac-own-${n}`, source: 'own code', key: TC_KEY, message: hex(message), mac: hex(aesCmac(unhex(TC_KEY), message)) };
  });
  return [{ name: 'cmac-subkeys', source: 'published: NIST SP 800-38B AES-256 examples, subkey generation', key: NIST_KEY, k1: hex(k1), k2: hex(k2) }, ...nist, ...own];
}

function gcmCases(): unknown[] {
  const zero = '00'.repeat(32);
  const cases = [
    { n: 13, key: zero, iv: '00'.repeat(12), aad: '', plaintext: '' },
    { n: 14, key: zero, iv: '00'.repeat(12), aad: '', plaintext: '00'.repeat(16) },
    { n: 16, key: GCM_KEY, iv: 'cafebabefacedbaddecaf888', aad: 'feedfacedeadbeeffeedfacedeadbeefabaddad2', plaintext: GCM_TEXT },
  ];
  return cases.map(({ n, ...c }) => {
    const { ciphertext, mac } = gcmSeal(unhex(c.key), unhex(c.iv), unhex(c.plaintext), unhex(c.aad));
    return { name: `gcm-test-case-${n}`, source: `published: GCM specification submitted to NIST (McGrew and Viega), appendix B test case ${n}`, ...c, ciphertext: hex(ciphertext), mac: hex(mac) };
  });
}

function applyCases(link: 'tc' | 'tm'): unknown[] {
  const key = link === 'tc' ? TC_KEY : TM_KEY;
  const source = `own code, layout and mask of 355.0 annex ${link === 'tc' ? 'E2' : 'E1'} and section 4.2.2.6.2`;
  const rows = [
    { name: 'first-frame', counter: 0n, size: 24, segmentHeader: 0xc0 }, { name: 'one-octet', counter: 0xffn, size: 1, segmentHeader: 0x40 },
    { name: 'large-number', counter: link === 'tc' ? 0xffff_fffdn : (1n << 40n) - 1n, size: 200, segmentHeader: 0xc0 },
    ...(link === 'tc' ? [{ name: 'no-segment-header', counter: 5n, size: 16, segmentHeader: undefined }] : []),
  ];
  return rows.map(({ name, counter, size, segmentHeader }) => {
    const sas = single(link === 'tc' ? 'ground' : 'craft', link, unhex(key), { counter });
    const data = seeded(size)(size);
    // Header bits outside the mask are set too, to show that they do not matter.
    const frame = link === 'tc'
      ? { link, primaryHeader: Uint8Array.of(0x20, 0xa1, 0x00, size + 27, 0x07), segmentHeader, data }
      : { link, primaryHeader: Uint8Array.of(0x0a, 0x11, 0x34, 0x56, 0x18, 0x00), data };
    const p = applySecurity(sas, frame);
    return {
      name: `${link}-apply-${name}`, source, key, spi: 9, storedCounter: String(counter), primaryHeader: hex(frame.primaryHeader),
      segmentHeader: link === 'tc' && segmentHeader !== undefined ? hex(Uint8Array.of(segmentHeader)) : null, data: hex(data),
      maskedHeader: hex(maskedHeader(frame, p.securityHeader)), securityHeader: hex(p.securityHeader), protectedData: hex(p.data), securityTrailer: hex(p.securityTrailer),
    };
  });
}

function replayCases(): unknown[] {
  const run = (link: 'tc' | 'tm', name: string, source: string, stored: bigint, window: number, numbers: readonly (bigint | [bigint, string])[]): unknown => {
    const key = link === 'tc' ? TC_KEY : TM_KEY;
    const receiver = single(link === 'tc' ? 'craft' : 'ground', link, unhex(key), { counter: stored, window });
    const header = link === 'tc' ? tcHeader : tmHeader;
    const segment = link === 'tc' ? { segmentHeader: 0xc0 } : {};
    return {
      name, source, link, key, spi: 9, storedCounter: String(stored), window,
      steps: numbers.map((entry) => {
        const [n, damage] = typeof entry === 'bigint' ? [entry, ''] : entry;
        const sender = single(link === 'tc' ? 'ground' : 'craft', link, unhex(key), { counter: n - 1n });
        const good = applySecurity(sender, { link, primaryHeader: header(0), ...segment, data: Uint8Array.of(1, 2, 3, 4) });
        const { securityHeader, data, securityTrailer } = good;
        const primaryHeader = header(damage === 'other channel' ? 1 : 0);
        if (damage === 'data') data[0] ^= 1;
        if (damage === 'MAC') securityTrailer[15] ^= 1;
        if (damage === 'number') securityHeader[securityHeader.length - 1] ^= 0x40;
        if (damage === 'SPI') securityHeader[1] ^= 2;
        const r = processSecurity(receiver, { link, primaryHeader, ...segment, securityHeader, data, securityTrailer });
        return {
          number: String(n), damage: damage || null, primaryHeader: hex(primaryHeader), segmentHeader: link === 'tc' ? 'c0' : null,
          securityHeader: hex(securityHeader), protectedData: hex(data), securityTrailer: hex(securityTrailer),
          status: r.status, data: r.status === 'ok' ? hex(r.data) : null, storedAfter: String(receiver.counter(9)),
        };
      }),
    };
  };
  const rules = '355.0 section 4.2.4 (order of checks, window rule); octets from own code';
  return [
    run('tc', 'tc-replay-and-window', rules, 10n, 4, [11n, 11n, 10n, 13n, 12n, 18n, 17n, 21n, 26n]),
    run('tc', 'tc-damage-moves-nothing', rules, 0n, 1024, [1n, [2n, 'data'], [3n, 'MAC'], [4n, 'number'], [5n, 'SPI'], [6n, 'other channel'], 2n, 1026n, 2051n]),
    run('tm', 'tm-replay-and-window', rules, 0n, 1_048_576, [1n, 1n, 4097n, 4096n, 1_052_674n, 1_052_673n]),
    run('tm', 'tm-damage-moves-nothing', rules, 7n, 16, [[8n, 'data'], [9n, 'MAC'], [10n, 'number'], [11n, 'SPI'], [12n, 'other channel'], 8n]),
  ];
}

/** Every PDU but OTAR and the verification reply, which the changeover sequence has. */
export function epPdus(): { name: string; source: string; pdu: EpPdu }[] {
  const annex = (n: string): string => `355.1 annex ${n} layout; octets from own code`;
  const own = (n: string): string => `355.1 section ${n} layout with own field sizes; octets from own code`;
  const bytes = seeded(77);
  const entry = (name: string, source: string, pdu: EpPdu) => ({ name, source, pdu });
  return [
    entry('activate-keys', annex('D4.3.2'), { kind: 'activate-keys', keyIds: [140, 141] }),
    entry('deactivate-keys', annex('D4.3.3'), { kind: 'deactivate-keys', keyIds: [128] }),
    entry('verify-keys', annex('D4.3.4'), { kind: 'verify-keys', keys: [{ keyId: 140, challenge: bytes(16) }] }),
    entry('destroy-keys', own('5.4'), { kind: 'destroy-keys', keyIds: [128] }),
    entry('key-inventory', own('5.4'), { kind: 'key-inventory', first: 0, last: 255 }),
    entry('key-inventory-reply', own('5.4'), { kind: 'key-inventory-reply', keys: [{ keyId: 1, state: 'active' }, { keyId: 128, state: 'destroyed' }, { keyId: 140, state: 'pre-active' }, { keyId: 141, state: 'deactivated' }] }),
    entry('create-sa-tc', own('5.5.1.6'), { kind: 'create-sa', link: 'tc', spi: 21, counter: 0n, window: 1024 }),
    entry('create-sa-tm', own('5.5.1.6'), { kind: 'create-sa', link: 'tm', spi: 22, counter: 0n, window: 1_048_576 }),
    entry('rekey-sa-tc', annex('D5.4'), { kind: 'rekey-sa', link: 'tc', spi: 11, keyId: 140, counter: 0x01020304n }),
    entry('rekey-sa-tm', annex('D5.4'), { kind: 'rekey-sa', link: 'tm', spi: 22, keyId: 141, counter: 0x0102030405060708n }),
    entry('start-sa-tc', annex('D5.2'), { kind: 'start-sa', link: 'tc', spi: 11, channels: [tc(0, 0), tc(0, 1)] }),
    entry('start-sa-tm', annex('D5.2'), { kind: 'start-sa', link: 'tm', spi: 22, channels: [tm(2)] }),
    entry('stop-sa', annex('D5.3'), { kind: 'stop-sa', link: 'tc', spi: 1 }),
    entry('expire-sa', annex('D5.5'), { kind: 'expire-sa', link: 'tm', spi: 17 }),
    entry('delete-sa', own('5.5'), { kind: 'delete-sa', link: 'tc', spi: 21 }),
    entry('set-arsn', annex('D5.6'), { kind: 'set-arsn', link: 'tc', spi: 1, counter: 500n }),
    entry('set-arsn-window', own('5.5'), { kind: 'set-arsn-window', link: 'tc', spi: 1, window: 2048 }),
    entry('sa-status', own('5.5'), { kind: 'sa-status', link: 'tc', spi: 11 }),
    entry('sa-status-reply', own('5.5'), { kind: 'sa-status-reply', link: 'tc', spi: 11, status: 11 }),
    entry('read-arsn', annex('D5.7'), { kind: 'read-arsn', link: 'tc', spi: 1 }),
    entry('read-arsn-reply-tc', annex('D5.7'), { kind: 'read-arsn-reply', link: 'tc', spi: 1, counter: 500n }),
    entry('read-arsn-reply-tm', annex('D5.7'), { kind: 'read-arsn-reply', link: 'tm', spi: 17, counter: 500n }),
    entry('ping', annex('D6.2.1'), { kind: 'ping' }),
    entry('ping-reply', annex('D6.2.1'), { kind: 'ping-reply' }),
    entry('log-status', own('5.6'), { kind: 'log-status' }),
    entry('log-status-reply', own('5.6'), { kind: 'log-status-reply', events: 2, space: 62 }),
    entry('dump-log', own('5.6'), { kind: 'dump-log' }),
    entry('dump-log-reply', own('5.6'), { kind: 'dump-log-reply', events: [{ tag: 2, spi: 1, number: 10 }, { tag: 4, spi: 0, number: 0x31 }] }),
    entry('erase-log', own('5.6'), { kind: 'erase-log' }),
    entry('erase-log-reply', own('5.6'), { kind: 'erase-log-reply', events: 0, space: 64 }),
    entry('self-test', own('5.6.1.5'), { kind: 'self-test' }),
    entry('self-test-reply', own('5.6.1.5'), { kind: 'self-test-reply', ok: true }),
    entry('self-test-reply-failed', own('5.6.1.5'), { kind: 'self-test-reply', ok: false }),
    entry('reset-alarm', annex('D6.2.2'), { kind: 'reset-alarm' }),
  ];
}

/** A key change without a gap, with every PDU and the state it leaves on the craft. */
function changeover(): unknown {
  const side = (which: 'ground' | 'craft'): SaTable => {
    const keys = new KeyStore();
    keys.put(1, unhex(MASTER_KEY), { state: 'active' });
    keys.put(128, unhex(TC_KEY), { state: 'active' });
    const sas = new SaTable(which, keys);
    for (const spi of [1, 11]) sas.create(spi, { link: 'tc' });
    sas.rekey(1, { keyId: 128 });
    sas.start(1, [tc(0, 0)]);
    sas.forgetTransitions();
    return sas;
  };
  const ground = new EpInitiator(side('ground'), { random: seeded(5) });
  const craft = new EpRecipient(side('craft'), { random: seeded(6) });
  const link = 'tc' as const;
  const command = (name: string, c: EpCommand): [string, () => Uint8Array] => [name, () => ground.send(c)];
  const steps: [string, () => Uint8Array][] = [
    ['otar', () => ground.otar(1, [140, 141])],
    command('activate', { kind: 'activate-keys', keyIds: [140] }),
    ['verify', () => ground.verifyKeys([140])],
    command('rekey standby', { kind: 'rekey-sa', link, spi: 11, keyId: 140, counter: 0n }),
    command('start standby', { kind: 'start-sa', link, spi: 11, channels: [tc(0, 0)] }),
    command('confirm', { kind: 'sa-status', link, spi: 11 }),
    command('stop old', { kind: 'stop-sa', link, spi: 1 }),
    command('expire old', { kind: 'expire-sa', link, spi: 1 }),
    command('deactivate old key', { kind: 'deactivate-keys', keyIds: [128] }),
  ];
  return {
    name: 'ep-key-changeover', source: '355.1 sections 3.2 and 3.3 for the order and states, annex D for the layouts; octets from own code',
    masterKey: { id: 1, hex: MASTER_KEY }, sessionKey: { id: 128, hex: TC_KEY },
    note: 'The IV in the reply to "verify" is random. Its first bit is 1 by a rule of this package.',
    steps: steps.map(([name, make]) => {
      const pdu = make();
      const out = craft.receive(pdu, 2);
      if (!out.done) throw new Error(`${name}: ${out.reason}`);
      if (out.reply) ground.receive(out.reply);
      return { name, command: hex(pdu), reply: out.reply ? hex(out.reply) : null, keys: craft.keys.list().map(({ id, state }) => ({ id, state })), sas: plain(craft.sas.list()) };
    }),
  };
}

function fsrCases(): unknown[] {
  const quiet: FrameSecurityReport = { alarm: false, badSequence: false, badMac: false, badSa: false, lastSpi: 1, lastSequence: 0x2a };
  const rows: [string, Partial<FrameSecurityReport>][] = [
    ['good', {}], ['alarm-kept', { alarm: true }], ['bad-sequence', { alarm: true, badSequence: true }], ['bad-mac', { alarm: true, badMac: true }],
    ['bad-sa', { alarm: true, badSa: true, lastSpi: 65534, lastSequence: 255 }],
  ];
  return rows.map(([name, change]) => {
    const report = { ...quiet, ...change };
    return { name: `fsr-${name}`, source: '355.1 section 4.2.2, bits laid out by hand in the test', report, ocf: hex(encodeFsr(report)) };
  });
}

function trainingCases(): unknown[] {
  return [0x0a1, 0x0a2].flatMap((scid) => {
    const keys = KeyStore.fromFile(trainingKeyFileFor(scid));
    return [1, 128, 133].map((id) => ({
      name: `training-keys-${scid.toString(16)}-${id}`, source: 'own code: SHA-256 of the ASCII label, scid and key ID as 16 bits each, and the common training key',
      label: 'KLGS-PUBLIC-TRAINING-KEY', scid, keyId: id, key: keys.use(id, ['pre-active', 'active'], hex),
    }));
  });
}

export function buildVectors(): unknown {
  return {
    format: 'klgs-link-security-vectors', version: 1,
    note: 'All keys are made for tests. Octets are hex, numbers of SAs are decimal strings. "own code" means that no independent source gives the value.',
    cmac: cmacCases(), gcm: gcmCases(), tcApply: applyCases('tc'), tmApply: applyCases('tm'), process: replayCases(),
    ep: epPdus().map(({ name, source, pdu }) => ({ name, source, fields: plain(pdu), pdu: hex(encodeEp(pdu)) })), epSequence: [changeover()],
    fsr: fsrCases(), trainingKeys: trainingCases(),
  };
}
