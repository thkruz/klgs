import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writePcapng } from '@klgs/packet-capture';
import { describe, expect, it } from 'vitest';
import { GroundNetwork } from '../src/index';
import type { SiteFrame } from '../src/index';
import { START, twoSites } from './spec';

// Runs only when the TSHARK environment variable holds the path of the tshark program.
const tshark = process.env.TSHARK;

describe.skipIf(!tshark)('tshark', () => {
  it('finds nothing wrong with two minutes of traffic', () => {
    const frames: SiteFrame[] = [];
    new GroundNetwork(twoSites(), { startMs: START, onFrame: (f) => frames.push(f) }).advanceTo(START + 120_000);
    const folder = mkdtempSync(join(tmpdir(), 'ground-network-'));
    try {
      for (const site of ['center', 'station']) {
        const file = join(folder, `${site}.pcapng`);
        const packets = frames.filter((f) => f.site === site).map(({ timeNs, data }) => ({ timeNs, data }));
        writeFileSync(file, writePcapng({ packets }));
        const read = (filter: string): string[] => execFileSync(tshark!, [
          '-r', file, '-o', 'ip.check_checksum:TRUE', '-o', 'tcp.check_checksum:TRUE', '-o', 'udp.check_checksum:TRUE', '-Y', filter,
        ], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
        expect(read('frame')).toHaveLength(packets.length);
        expect(read('_ws.malformed || ip.checksum.status == 0 || tcp.checksum.status == 0 || udp.checksum.status == 0 || tcp.analysis.flags')).toEqual([]);
        for (const protocol of ['arp', 'ntp', 'dns', 'tcp.port == 8080']) expect(read(protocol).length).toBeGreaterThan(1);
      }
    } finally { rmSync(folder, { recursive: true }); }
  }, 60_000);
});
