// The integrity examples of RFC 9173 Appendix A. Verified erratum 9291 adds the bundle age block that A.1 and A.4 lack.
import { describe, expect, it } from 'vitest';
import { BlockType, ScopeFlag, WireError, addBib, bundleAgeBlock, decodeBundle, decodeSecurityBlock, encodeBlock, encodeBundle, encodePrimary, encodeSecurityBlock, integrityInput, payloadBlock, verifyBib } from '../src';
import type { Bundle, Primary, ShaVariant } from '../src';
import { hex, text, unhex } from './hex';

const KEY = unhex('1a2b1a2b1a2b1a2b1a2b1a2b1a2b1a2b');
const PRIMARY = '88070000820282010282028202018202820201820018281a000f4240';
const PAYLOAD = '85010100005823526561647920746f2067656e657261746520612033322d62797465207061796c6f6164';
const A1_BIB = '850b0200005856810101018202820201828201078203008181820158403bdc69b3a34a2b5d3a8554368bd1e808f606219d2a10a846eae3886ae4ecc83c4ee550fdfb1cc636b904e2f1a73e303dcd4b6ccece003e95e8164dcc89a156e1';
const A3_HMACS = ['cac6ce8e4c5dae57988b757e49a6dd1431dc04763541b2845098265bc817241b', '3ed614c0d97f49b3633627779aa18a338d212bf3c92b97759d9739cd50725596'];
const a3Bib = (first: string) => `850b030000585c8200020101820282030082820105820300828182015820${first}8182015820${A3_HMACS[1]}`;
const A4_BIB = '850b030000584681010101820282020182820106820307818182015830f75fe4c37f76f046165855bd5ff72fbfd4e3a64b4695c40e2b787da005ae819f0a2e30a2e8b325527de8aefb52e73d71';

const primary: Primary = { flags: 0, crcType: 0, destination: 'ipn:1.2', source: 'ipn:2.1', reportTo: 'ipn:2.1', created: { time: 0, sequence: 40 }, lifetime: 1_000_000 };
const payload = payloadBlock(text('Ready to generate a 32-byte payload'));
const plainBundle = (ageNumber: number): Bundle => ({ primary, blocks: [bundleAgeBlock(ageNumber, 300), payload] });

describe('RFC 9173 Appendix A', () => {
  it('A.1: HMAC 512/512 over the payload alone', () => {
    const b = addBib(plainBundle(3), { targets: [1], key: KEY, source: 'ipn:2.1', shaVariant: 7, scopeFlags: 0, blockNumber: 2 });
    expect(hex(encodePrimary(b.primary))).toBe(PRIMARY);
    expect(hex(encodeBlock(b.blocks[0]))).toBe(A1_BIB);
    const wire = `9f${PRIMARY}${A1_BIB}85070300004319012c${PAYLOAD}ff`;
    expect(hex(encodeBundle(b))).toBe(wire);
    expect(verifyBib(decodeBundle(unhex(wire)), 2, KEY)).toEqual({ ok: true, targets: [{ target: 1, ok: true }] });
  });

  it('A.1 as first published has no bundle age block, so it is refused', () => {
    expect(() => decodeBundle(unhex(`9f${PRIMARY}${A1_BIB}${PAYLOAD}ff`))).toThrow(/bundle age/);
  });

  it('A.3: HMAC 256/256 over the primary block and the bundle age block', () => {
    const options = { targets: [0, 2], key: KEY, source: 'ipn:3.0', shaVariant: 5, scopeFlags: 0, blockNumber: 3 } as const;
    // The published value of the primary block has a byte string head in its input. Erratum 9192 gives the value without it.
    const published = addBib(plainBundle(2), { ...options, targets: [0, 2], wrapPrimaryTarget: true });
    expect(hex(encodeBlock(published.blocks[0]))).toBe(a3Bib(A3_HMACS[0]));
    const corrected = addBib(plainBundle(2), { ...options, targets: [0, 2] });
    expect(hex(encodeBlock(corrected.blocks[0]))).toBe(a3Bib('8e059b8e71f7218264185a666bf3e453076f2b883f4dce9b3cdb6464ed0dcf0f'));
    expect(verifyBib(corrected, 3, KEY).ok).toBe(true);
    expect(verifyBib(published, 3, KEY, { wrapPrimaryTarget: true }).ok).toBe(true);
    expect(verifyBib(published, 3, KEY)).toEqual({ ok: false, reason: 'hmac-mismatch', targets: [{ target: 0, ok: false, reason: 'hmac-mismatch' }, { target: 2, ok: true }] });
  });

  it('A.3: the full published bundle, with its encryption block, decodes and encodes to the same bytes', () => {
    const bcb = '850c04010058348101020182028202018382014c5477656c76653132313231328202018204008181820150efa4b5ac0108e3816c5606479801bc04';
    const wire = `9f${PRIMARY}${a3Bib(A3_HMACS[0])}${bcb}85070200004319012c850101000058233a09c1e63fe23a7f66a59c7303837241e070b02619fc59c5214a22f08cd70795e73e9aff`;
    const b = decodeBundle(unhex(wire));
    expect(hex(encodeBundle(b))).toBe(wire);
    expect(verifyBib(b, 3, KEY, { wrapPrimaryTarget: true }).ok).toBe(true);
    expect(() => addBib(b, { targets: [1], key: KEY, source: 'ipn:2.1' })).toThrow(/already/);
  });

  it('A.4: HMAC 384/384 with full scope, before the encryption step', () => {
    const b = addBib(plainBundle(4), { targets: [1], key: KEY, source: 'ipn:2.1', blockNumber: 3 });
    expect(hex(integrityInput(b, 1, 7, b.blocks[0]))).toBe(`07${PRIMARY}0101000b0300${PAYLOAD.slice(10)}`);
    expect(hex(encodeBlock(b.blocks[0]))).toBe(A4_BIB);
  });
});

describe('integrity blocks', () => {
  const signed = (scopeFlags = 7, shaVariant: ShaVariant = 6) => addBib(
    { primary: { ...primary, crcType: 2 }, blocks: [bundleAgeBlock(2, 5, { crcType: 1 }), { ...payload, crcType: 1 }] },
    { targets: [0, 1], key: KEY, source: 'ipn:2.1', scopeFlags, shaVariant });
  const reason = (b: Bundle, key = KEY) => { const r = verifyBib(b, 3, key); return r.ok ? 'ok' : r.reason; };
  const edit = (b: Bundle, number: number, change: object): Bundle => ({ ...b, blocks: b.blocks.map((x) => (x.number === number ? { ...x, ...change } : x)) });

  it.each([5, 6, 7] as const)('SHA variant %i goes over the wire', (variant) => {
    for (let scope = 0; scope < 8; scope++) expect(reason(decodeBundle(encodeBundle(signed(scope, variant))))).toBe('ok');
  });

  it('takes the CRC off its targets only, and leaves the input bundle alone', () => {
    const b = signed();
    expect([b.primary.crcType, ...b.blocks.map((x) => [x.number, x.crcType])]).toEqual([0, [3, 0], [2, 1], [1, 0]]);
    expect(payload.crcType).toBe(0);
  });

  it('finds a changed payload, primary block or key', () => {
    expect(reason(edit(signed(), 1, { data: text('other') }))).toBe('hmac-mismatch');
    expect(reason({ ...signed(), primary: { ...primary, lifetime: 1 } })).toBe('hmac-mismatch');
    expect(reason(signed(), text('another key'))).toBe('hmac-mismatch');
  });

  it('covers headers only when the scope flags say so', () => {
    const flags = { flags: 1 };
    expect(reason(edit(signed(0), 1, flags))).toBe('ok');
    expect(reason(edit(signed(ScopeFlag.targetHeader), 1, flags))).toBe('hmac-mismatch');
    expect(reason(edit(signed(ScopeFlag.primaryBlock), 3, flags))).toBe('ok');
    expect(reason(edit(signed(ScopeFlag.securityHeader), 3, flags))).toBe('hmac-mismatch');
  });

  it('gives a reason and does not throw on a block it cannot check', () => {
    const b = signed();
    const asb = decodeSecurityBlock(b.blocks[0].data);
    const swap = (change: object) => reason(edit(b, 3, { data: encodeSecurityBlock({ ...asb, ...change }) }));
    expect(verifyBib(b, 9, KEY)).toEqual({ ok: false, reason: 'no-such-bib', targets: [] });
    expect(swap({ contextId: 2 })).toBe('unsupported-context');
    expect(swap({ parameters: [[1, 9]] })).toBe('unsupported-variant');
    expect(swap({ parameters: [[1, 6], [1, 6]] })).toBe('malformed');
    expect(swap({ parameters: [[2, text('wrapped')]] })).toBe('wrapped-key-unsupported');
    expect(swap({ parameters: undefined })).toBe('ok'); // The defaults are variant 6 and scope 7.
    expect(swap({ targets: [0, 8] })).toBe('missing-target');
    expect(swap({ targets: [0, 3] })).toBe('invalid-target');
    expect(swap({ results: [[], []] })).toBe('missing-result');
    expect(swap({ results: [[[1, new Uint8Array(3)]], asb.results[1]] })).toBe('hmac-mismatch');
    const bcb = { type: BlockType.confidentiality, number: 7, flags: 0, crcType: 0 as const, data: encodeSecurityBlock({ targets: [3], contextId: 2, source: 'ipn:2.1', results: [[]] }) };
    expect(reason({ ...b, blocks: [bcb, ...b.blocks] })).toBe('encrypted');
    const data = b.blocks[0].data;
    for (let n = 0; n < data.length; n++) expect(reason(edit(b, 3, { data: data.slice(0, n) }))).toBe('malformed');
    for (let i = 0; i < data.length; i++) { const bad = data.slice(); bad[i] ^= 0x40; expect(() => reason(edit(b, 3, { data: bad }))).not.toThrow(); }
  });

  it('refuses targets that cannot be signed', () => {
    const o = { key: KEY, source: 'ipn:2.1' };
    expect(() => addBib(signed(), { ...o, targets: [1] })).toThrow(/already/);
    expect(() => addBib(signed(), { ...o, targets: [3] })).toThrow(/cannot be a target/);
    expect(() => addBib(signed(), { ...o, targets: [2], blockNumber: 3 })).toThrow(/taken/);
    expect(() => addBib(plainBundle(2), { ...o, targets: [5] })).toThrow(/no block 5/);
    expect(() => addBib(plainBundle(2), { ...o, targets: [] })).toThrow(RangeError);
    expect(() => addBib(plainBundle(2), { ...o, targets: [1], key: new Uint8Array(0) })).toThrow(/empty/);
    const both = addBib(signed(), { ...o, targets: [2] });
    expect([verifyBib(both, 3, KEY).ok, verifyBib(both, 4, KEY).ok]).toEqual([true, true]);
  });

  it('does not break an earlier signature when it signs the primary block', () => {
    const o = { key: KEY, source: 'ipn:2.1' };
    const withCrc: Bundle = { ...plainBundle(2), primary: { ...primary, crcType: 2 } };
    // The first HMAC covers the primary block with its CRC. Signing the primary block removes that CRC.
    expect(() => addBib(addBib(withCrc, { ...o, targets: [1] }), { ...o, targets: [0] })).toThrow(/sign the primary block first/);
    const unscoped = addBib(addBib(withCrc, { ...o, targets: [1], scopeFlags: 0 }), { ...o, targets: [0] });
    const primaryFirst = addBib(addBib(withCrc, { ...o, targets: [0] }), { ...o, targets: [1] });
    const noCrc = addBib(addBib(plainBundle(2), { ...o, targets: [1] }), { ...o, targets: [0] });
    for (const b of [unscoped, primaryFirst, noCrc]) expect(b.blocks.filter((x) => x.type === BlockType.integrity).map((x) => verifyBib(b, x.number, KEY).ok)).toEqual([true, true]);
    const together = addBib(withCrc, { ...o, targets: [0, 1] });
    expect(verifyBib(together, together.blocks[0].number, KEY).ok).toBe(true);
  });

  it('refuses a security block with repeated targets', () => {
    expect(() => decodeSecurityBlock(unhex('8201010100820282020182 8080'))).toThrow(WireError);
  });
});
