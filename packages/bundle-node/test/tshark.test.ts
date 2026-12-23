import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writePcapng } from '@klgs/packet-capture';
import { describe, expect, it } from 'vitest';
import { bytes, chain } from './chain';

// Runs only when the TSHARK environment variable holds the path of the tshark program.
const tshark = process.env.TSHARK;

describe.skipIf(!tshark)('tshark', () => {
  // Two passes (-2), because one pass reports a segment as the last one before it has seen the next.
  it('reads every bundle with the fields that were sent', () => {
    const c = chain();
    c.plan([10_000, 100_000]);
    for (const n of [20, 1000, 40_000]) c.command(bytes(n));
    c.to(100_000);
    const folder = mkdtempSync(join(tmpdir(), 'bundle-node-'));
    try {
      for (const [site, protocol] of [['center', 'tcpcl'], ['antenna', 'ltp']]) {
        const file = join(folder, `${site}.pcapng`);
        writeFileSync(file, writePcapng({ packets: c.frames.filter((f) => f.site === site).map(({ timeNs, data }) => ({ timeNs, data })) }));
        const read = (...args: string[]): string[] => execFileSync(tshark!, ['-2', '-r', file, ...args], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
        expect(read('-Y', '_ws.malformed || _ws.expert.severity >= 0x800000')).toEqual([]);
        // The one warning that belongs here: a signed primary block has no CRC (RFC 9171 section 4.3.1).
        const warnings = read('-Y', '_ws.expert.severity == 0x600000'), signed = read('-Y', '_ws.expert.message contains "Primary block does not have a CRC"');
        expect(warnings).toEqual(signed);
        expect(read('-Y', protocol).length).toBeGreaterThan(5);
        const sequences = read('-Y', 'bpv7', '-T', 'fields', '-e', 'bpv7.create_ts.seqno');
        expect(sequences.flatMap((x) => x.split(','))).toEqual(['1', '2', '3']);
      }
    } finally { rmSync(folder, { recursive: true }); }
  }, 60_000);
});
