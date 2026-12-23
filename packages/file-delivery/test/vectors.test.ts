import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CfdpError, decodePdu, encodePdu, fileChecksum } from '../src';
import { bytes, file, hex } from './util';
import { checksumOf, json, vectors } from './vectors';

const path = new URL('../vectors/cfdp.json', import.meta.url);
const list = (items: unknown[]) => `[\n${items.map((i) => `    ${JSON.stringify(i)}`).join(',\n')}\n  ]`;

describe('vectors', () => {
  const made = vectors();

  // UPDATE_VECTORS=1 rewrites the file.
  it('cfdp.json matches what the code makes', () => {
    if (process.env.UPDATE_VECTORS) writeFileSync(path, `{\n  "pdus": ${list(made.pdus)},\n  "checksums": ${list(made.checksums)},\n  "exchanges": ${list(made.exchanges)},\n  "refused": ${list(made.refused)}\n}\n`);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(made);
  });

  it('the cancelled EOF carries the checksum of its 8 octets', () => {
    expect(fileChecksum(0, file(8).map((_, i) => i))).toBe(0x0406080a);
  });

  it.each(made.pdus)('decodes and encodes: $name', (k) => {
    const pdu = decodePdu(bytes(k.bytes));
    expect(json(pdu)).toEqual(k.fields);
    expect(hex(encodePdu(pdu))).toBe(k.bytes);
  });

  it.each(made.refused)('refuses: $name', (k) => {
    expect(() => decodePdu(bytes(k.bytes))).toThrow(CfdpError);
  });

  it.each(made.checksums)('checksum: $name', (k) => {
    expect(checksumOf(k)).toBe(k.checksum);
  });
});
