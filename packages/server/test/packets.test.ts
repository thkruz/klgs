import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import dictionary from '@klgs/mission-klsat/protocol/dictionary.json';
import { decode, fromHex, OPCODE, APID } from '@klgs/mission-klsat/codec';
import { expandLayout, getPath, itemValues, TM_APIDS } from '@klgs/mission-klsat/layout';
import { PacketStore } from '../src/packetStore';

const dict = dictionary as any;
const fixtures: { name: string; hex: string; decoded: any }[] = JSON.parse(readFileSync(new URL('../../../missions/klsat/protocol/fixtures.json', import.meta.url), 'utf8'));
const tmFixtures = fixtures.filter((f) => f.decoded?.kind && f.decoded.kind !== 'command' && f.decoded.kind !== 'linkSecurityReply');
const apidOf = (kind: string) => ({ housekeeping: 1, sensors: 2, attitude: 3, imageChunk: 8, verification: 9, gps: 10, craftStatus: 11 } as Record<string, number>)[kind];

/** Every leaf of a decoded packet as a path, apart from the header fields and the payload discriminator. */
function leaves(o: any, prefix = ''): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(o)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (!prefix && ['kind', 'seq', 'utcMs', 'playback'].includes(k)) continue;
    if (p === 'payload.type') continue;
    if (p === 'payload.images') { out.push(p + '.length'); continue; }
    if (v !== null && typeof v === 'object') out.push(...leaves(v, p)); else out.push(p);
  }
  return out;
}

describe('packet viewer items vs fixtures', () => {
  for (const f of tmFixtures) {
    it(`${f.name}: every item matches the decoded packet and the raw bytes`, () => {
      const bytes = fromHex(f.hex);
      const p = decode(bytes);
      const apid = apidOf(p.kind);
      const items = itemValues(apid, p, bytes);
      const present = items.filter((i) => i.present);
      for (const v of present) {
        const dv = getPath(p, v.item.path);
        // the value read from the bytes through the layout equals the decoded value (NaN is null)
        if (v.item.type === 'bytes') expect(v.raw, v.item.id).toBe(bytes.length - v.start);
        else if (typeof dv === 'boolean') expect(v.raw, v.item.id).toBe(dv ? 1 : 0);
        else if (typeof dv === 'number') expect(v.raw, v.item.id).toBe(dv);
        else expect(v.raw, v.item.id).toBeNull();
        expect(v.value, v.item.id).toBe(v.item.type === 'bytes' ? (dv as string).length / 2 : dv);
        expect(v.end, v.item.id).toBeLessThanOrEqual(bytes.length);
        if (v.item.enum) expect(v.enumText, `${v.item.id} enum text`).toBeDefined();
      }
      // every decoded field has an item
      const paths = new Set(present.map((v) => v.item.path));
      for (const l of leaves(f.decoded)) expect(paths.has(l), `${l} has no item`).toBe(true);
      // items that are not present are optional blocks, conditional payloads, or the channel record missing from a protocol 1 log
      for (const v of items.filter((i) => !i.present)) expect(v.item.optional !== undefined || v.item.when !== undefined, `${v.item.id} absent`).toBe(true);
    });
  }
  it('marks the network position block absent in a 44-byte GPS packet and present when sent', () => {
    const plain = fixtures.find((f) => f.name === 'gps-sim-only')!; const net = fixtures.find((f) => f.name === 'gps-net-position')!;
    const absent = (n: typeof plain) => itemValues(APID.GPS, decode(fromHex(n.hex)), fromHex(n.hex)).filter((v) => v.item.optional === 'net');
    expect(absent(plain).length).toBe(6); expect(absent(plain).every((v) => !v.present)).toBe(true);
    expect(absent(net).every((v) => v.present)).toBe(true);
  });
  it('shows 6 channel records for a protocol 1 housekeeping packet', () => {
    expect(expandLayout(1, 6).filter((i) => !i.group).length).toBe(expandLayout(1, 7).filter((i) => !i.group).length - 1);
  });
});

describe('packet store', () => {
  it('keeps the latest packet and raw bytes per APID per target, with counts and a measured rate', () => {
    const s = new PacketStore();
    const hk = fixtures.find((f) => f.name === 'hk-live')!;
    const bytes = fromHex(hk.hex); const p = decode(bytes);
    for (let i = 0; i < 5; i++) s.record('sim', 1, bytes, p, 1000 + i * 1000);
    s.record('phone', 3, fromHex(fixtures.find((f) => f.name === 'att-physical')!.hex), decode(fromHex(fixtures.find((f) => f.name === 'att-physical')!.hex)), 0);
    const sum = s.summary('sim', 1);
    expect(sum.count).toBe(5); expect(sum.lastAtMs).toBe(5000); expect(sum.rateHz).toBeCloseTo(1, 5); expect(sum.nominalHz).toBe(1);
    expect(s.summary('sim', 3).count).toBe(0);
    expect(s.summary('phone', 3).count).toBe(1);
    expect(s.list('sim').map((x) => x.apid)).toEqual(TM_APIDS);
    const d = s.detail('sim', 1)!;
    expect(d.hex).toBe(hk.hex); expect(d.channels).toBe(6); expect(d.items.length).toBe(expandLayout(1, 6).length);
    expect(s.detail('sim', 2)).toBeNull();
    expect(s.reply('sim', null, 9, 5000).detail).toBeNull();
    JSON.stringify(s.reply('sim', 1, 9, 5000));
  });
});
