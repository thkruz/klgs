import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeEp } from '../src';
import { buildVectors, epPdus, plain } from './vectors';
import { unhex } from './helpers';

const FILE = new URL('../vectors/security.json', import.meta.url);
if (process.env.KLGS_WRITE_VECTORS) writeFileSync(FILE, `${JSON.stringify(buildVectors(), null, 1)}\n`);
type Case = { name: string; source: string } & Record<string, unknown>;
const file = JSON.parse(readFileSync(FILE, 'utf8')) as Record<string, Case[]>;
const named = (group: string, name: string): Case => file[group].find((c) => c.name === name)!;

describe('vectors/security.json', () => {
  it('is what the code makes now', () => expect(file).toEqual(buildVectors()));
  it('says where every case comes from, and names are unique', () => {
    const all = Object.values(file).filter(Array.isArray).flat();
    expect(all.length).toBeGreaterThan(50);
    expect(all.filter((c) => !/^(published: |own code|355\.[01] )/.test(c.source))).toEqual([]);
    expect(new Set(all.map((c) => c.name)).size).toBe(all.length);
  });

  it('has training keys that another SHA-256 gives as well', () => {
    const common = JSON.parse(readFileSync(new URL('../src/link-keys.training.json', import.meta.url), 'utf8')) as { keys: { id: number; hex: string }[] };
    expect(file.trainingKeys).toHaveLength(6);
    for (const c of file.trainingKeys) {
      const id = Number(c.keyId), text = Buffer.concat([Buffer.from(`${String(c.label)}\0${String.fromCharCode(Number(c.scid))}\0${String.fromCharCode(id)}`, 'latin1'), unhex(common.keys.find((k) => k.id === id)!.hex)]);
      expect(text).toHaveLength(24 + 4 + 32);
      expect(c.key).toBe(createHash('sha256').update(text).digest('hex'));
    }
    expect(new Set(file.trainingKeys.map((c) => c.key)).size).toBe(6);
  });

  it('has the CMAC values that NIST SP 800-38B publishes for AES-256', () => {
    expect([0, 16, 40, 64].map((n) => named('cmac', `cmac-nist-${n}`).mac)).toEqual([
      '028962f61b7bf89efc6b551f4667d983', '28a7023f452e8f82bd4bf28d8c37c35c', 'aaf3d8f1de5640c232f5b169b9c911e6', 'e1992190549f6ed5696a2c056c315410']);
    expect(named('cmac', 'cmac-subkeys')).toMatchObject({ k1: 'cad1ed03299eedac2e9a99808621502f', k2: '95a3da06533ddb585d3533010c42a0d9' });
  });
  it('has the published GCM values for test cases 13, 14 and 16', () => {
    expect(named('gcm', 'gcm-test-case-13').mac).toBe('530f8afbc74536b9a963b4f1c4cb738b');
    expect(named('gcm', 'gcm-test-case-14')).toMatchObject({ ciphertext: 'cea7403d4d606b6e074ec5d3baf39d18', mac: 'd0d1c8a799996bf0265b98b5d48ab919' });
    expect(named('gcm', 'gcm-test-case-16')).toMatchObject({
      ciphertext: '522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662', mac: '76fc6ece0f4e1768cddf8853bb2d551b' });
  });

  it('has the expected outcome for each replay and window step', () => {
    const steps = (name: string) => (named('process', name).steps as { status: string }[]).map((s) => s.status.replace('bad-', '')).join(' ');
    expect(steps('tc-replay-and-window')).toBe('ok sequence sequence ok sequence sequence ok ok sequence');
    expect(steps('tc-damage-moves-nothing')).toBe('ok mac mac mac spi spi ok ok sequence');
    expect(steps('tm-replay-and-window')).toBe('ok sequence ok sequence sequence ok');
    expect(steps('tm-damage-moves-nothing')).toBe('mac mac mac spi spi ok');
  });

  it('has EP PDUs with the octets worked out by hand from the figures', () => {
    const at = (name: string) => named('ep', name).pdu;
    expect(at('activate-keys')).toBe('020020008c008d');
    expect(at('deactivate-keys')).toBe('0300100080');
    expect(at('destroy-keys')).toBe('0600100080');
    expect(at('key-inventory')).toBe('070020000000ff');
    expect(at('key-inventory-reply')).toBe('870070' + '0004' + '000101' + '008003' + '008c00' + '008d02');
    // Service bits 0 1, IV 0, SN 4, PL 0, MAC 16; no encryption suite, no IV; CMAC suite; mask; number; window.
    expect(at('create-sa-tc')).toBe('110100' + '0015' + '401010' + '00' + '00' + '0102' + '0c' + '0000fc0000ffffffffffffff' + '0400000000' + '0400000400');
    expect(at('create-sa-tm')).toBe('210188' + '0016' + 'cc0010' + '0101' + '0c' + '00'.repeat(12) + '0101' + '14' + '000e00000000ffff' + '00'.repeat(12) + '00' + '0400100000');
    expect(at('rekey-sa-tc')).toBe('160080' + '000b' + '008c' + '0000000000000000' + '01020304');
    expect(at('rekey-sa-tm')).toBe('260080' + '0016' + '008d' + '00000000' + '0102030405060708');
    // Version 0, spacecraft 0x00A1, channel 0, MAP 0 and 1; then TM channel 2.
    expect(at('start-sa-tc')).toBe('1b0050' + '000b' + '000a1000' + '000a1001');
    expect(at('start-sa-tm')).toBe('2b0030' + '0016' + '000a1080');
    expect(at('stop-sa')).toBe('1e00100001');
    expect(at('expire-sa')).toBe('2900100011');
    expect(at('delete-sa')).toBe('1400100015');
    expect(at('set-arsn')).toBe('1a0070' + '0001' + '0000000000000000000001f4');
    expect(at('set-arsn-window')).toBe('150030' + '0001' + '00000800');
    expect(at('sa-status')).toBe('1f0010000b');
    expect(at('sa-status-reply')).toBe('9f0018000b0b');
    expect(at('read-arsn')).toBe('1000100001');
    expect(at('read-arsn-reply-tc')).toBe('900030' + '0001' + '000001f4');
    expect(at('read-arsn-reply-tm')).toBe('a00070' + '0011' + '0000000000000000000001f4');
    expect(['ping', 'ping-reply', 'log-status', 'dump-log', 'erase-log', 'self-test', 'reset-alarm'].map(at)).toEqual(['310000', 'b10000', '320000', '330000', '340000', '350000', '370000']);
    expect(at('log-status-reply')).toBe('b200200002003e');
    expect(at('erase-log-reply')).toBe('b4002000000040');
    expect(at('dump-log-reply')).toBe('b30090' + '02003000010000000a' + '040030000000000031');
    expect(at('self-test-reply')).toBe('b5000800');
    expect(at('self-test-reply-failed')).toBe('b5000880');
    expect(at('verify-keys')).toMatch(/^040090008c.{32}$/);
  });
  it.each(epPdus())('decodes $name back to its fields', ({ name, pdu }) => {
    expect(decodeEp(unhex(String(named('ep', name).pdu)))).toEqual(pdu);
    expect(plain(pdu)).toEqual(named('ep', name).fields);
  });
  it('has frame security reports with the bits of section 4.2.2', () => {
    expect(file.fsr.map((c) => c.ocf)).toEqual(['c000012a', 'c800012a', 'cc00012a', 'ca00012a', 'c9fffeff']);
  });
});
