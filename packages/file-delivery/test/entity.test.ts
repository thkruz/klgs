import { describe, expect, it } from 'vitest';
import { CfdpError, Entity, MemoryStore, bytesSource, decodePdu, transactionKey } from '../src';
import type { EntityEvent, EntityOptions, ReceiverSnapshot, TransactionId } from '../src';
import { file, hex, random } from './util';

function ground(options: Partial<EntityOptions> = {}) {
  const stores = new Map<string, MemoryStore>();
  const openStore = (id: TransactionId) => {
    const key = transactionKey(id);
    const store = stores.get(key) ?? new MemoryStore();
    stores.set(key, store);
    return store;
  };
  return { stores, openStore, entity: new Entity({ id: 1n, maxTransactions: 4, maxFileSize: 1 << 20, openStore, settings: { segmentSize: 32 }, ...options }) };
}
const craft = (options: Partial<EntityOptions> = {}) => ground({ id: 0xa1n, ...options }).entity;
const send = (e: Entity, n: bigint, data: Uint8Array) => e.send({ destinationId: 1n, sequenceNumber: n, file: bytesSource(data), sourceName: `images/${n}.jpg`, destinationName: `images/${n}.jpg` }, 0);
const finished = (events: EntityEvent[], role: string) => events.filter((e) => e.role === role && e.event.type === 'finished');

describe('entity', () => {
  it('sends one file after another, and a broken one does not block', () => {
    const a = craft();
    a.send({ destinationId: 1n, sequenceNumber: 1n, file: { size: 100, read: () => { throw new Error('EIO'); } }, sourceName: 'a', destinationName: 'a' }, 0);
    send(a, 2n, file(96));
    send(a, 3n, file(64));
    const out: string[] = [];
    for (let p = a.nextPdu(0); p; p = a.nextPdu(0)) {
      const d = decodePdu(p);
      out.push(`${d.sequenceNumber} ${d.type}`);
    }
    expect(out.filter((s) => !s.startsWith('1 '))).toEqual(['2 metadata', '2 fileData', '2 fileData', '2 fileData', '2 eof', '3 metadata', '3 fileData', '3 fileData', '3 eof']);
    expect(out).toContain('1 eof');
  });

  it('limits the open transactions, without answering for those it cannot take', () => {
    const a = craft({ maxTransactions: 2 });
    send(a, 1n, file(10));
    send(a, 2n, file(10));
    expect(() => send(a, 3n, file(10))).toThrow(CfdpError);

    const g = ground({ maxTransactions: 1 }).entity;
    const out: Uint8Array[] = [];
    for (let p = a.nextPdu(0); p; p = a.nextPdu(0)) out.push(p);
    for (const p of out) g.receive(p, 0);
    expect(g.open).toBe(1);
    const replies: ReturnType<typeof decodePdu>[] = [];
    for (let p = g.nextPdu(0); p; p = g.nextPdu(0)) replies.push(decodePdu(p));
    expect(replies.every((r) => r.sequenceNumber === replies[0]!.sequenceNumber)).toBe(true);
  });

  it('ignores PDUs for another entity and throws for octets that are no PDU', () => {
    const a = craft();
    send(a, 1n, file(10));
    const g = ground({ id: 9n }).entity;
    expect(g.receive(a.nextPdu(0)!, 0)).toBe(false);
    expect(g.open).toBe(0);
    expect(() => g.receive(Uint8Array.of(1, 2, 3), 0)).toThrow(CfdpError);
  });

  it('restores a receiver from plain JSON, at any point of the transfer', () => {
    const data = file(1000, 3);
    // Lose two file data PDUs, restart the ground after `stop` steps.
    for (let stop = 1; stop < 45; stop += 1) {
      const a = craft();
      send(a, 7n, data);
      let g = ground();
      let now = 0;
      let count = 0;
      const events: EntityEvent[] = [];
      for (let i = 0; i < 400 && (a.open > 0 || g.entity.open > 0); i++) {
        now += 500;
        a.tick(now);
        g.entity.tick(now);
        const down = a.nextPdu(now);
        if (down && ![3, 9].includes(count++)) g.entity.receive(down, now);
        const up = g.entity.nextPdu(now);
        if (up) a.receive(up, now);
        events.push(...a.takeEvents(), ...g.entity.takeEvents());
        const open = i === stop ? g.entity.receiver({ sourceId: 0xa1n, sequenceNumber: 7n }) : undefined;
        if (open) {
          const saved = JSON.parse(JSON.stringify(open.snapshot())) as ReceiverSnapshot;
          const { stores, openStore } = g;
          const entity = new Entity({ id: 1n, maxTransactions: 4, maxFileSize: 1 << 20, openStore, settings: { segmentSize: 32 } });
          entity.restore(saved, now);
          g = { entity, stores, openStore };
        }
      }
      expect(a.open + g.entity.open, `restart after step ${stop}`).toBe(0);
      expect(hex(g.stores.get('161:7')!.bytes())).toBe(hex(data));
      expect(finished(events, 'sender')[0]!.event).toMatchObject({ condition: 0, delivery: 'complete' });
    }
  });

  it('delivers several files intact over a channel that loses, repeats and reorders, with breaks in contact', () => {
    for (let seed = 1; seed <= 150; seed++) {
      const r = random(seed);
      const files = [file(Math.floor(r() * 1500), seed), file(Math.floor(r() * 400), seed + 1)];
      const settings = { segmentSize: 32, maxPduSize: 96, ackLimit: 40, nakLimit: 40 };
      const a = craft({ settings });
      const g = ground({ settings });
      files.forEach((f, i) => send(a, BigInt(i), f));
      const loss = r() * 0.35;
      let now = 0;
      let frozen = false;
      let wire: { at: number; toGround: boolean; pdu: Uint8Array }[] = [];
      const events: EntityEvent[] = [];
      const put = (toGround: boolean, pdu: Uint8Array | undefined) => {
        if (!pdu) return;
        const copies = r() < 0.05 ? 2 : 1;
        for (let i = 0; i < copies; i++) if (r() >= loss) wire.push({ at: now + 100 + Math.floor(r() * 1500), toGround, pdu });
      };
      for (let step = 0; step < 40_000 && (a.open > 0 || g.entity.open > 0 || wire.length > 0); step++) {
        now += 100;
        if (r() < (frozen ? 0.02 : 0.005)) {
          frozen = !frozen;
          for (const e of [a, g.entity]) frozen ? e.freeze(now) : e.thaw(now);
        }
        // Without contact, what was on the way is gone and time jumps.
        if (frozen) { wire = []; now += 20_000; continue; }
        a.tick(now);
        g.entity.tick(now);
        const due = wire.filter((w) => w.at <= now).sort((x, y) => x.at - y.at);
        wire = wire.filter((w) => w.at > now);
        for (const w of due) (w.toGround ? g.entity : a).receive(w.pdu, now);
        put(true, a.nextPdu(now));
        put(false, g.entity.nextPdu(now));
        events.push(...a.takeEvents(), ...g.entity.takeEvents());
      }
      expect(a.open + g.entity.open, `seed ${seed}`).toBe(0);
      files.forEach((f, i) => expect(hex(g.stores.get(`161:${i}`)!.bytes()), `seed ${seed} file ${i}`).toBe(hex(f)));
      expect(finished(events, 'receiver'), `seed ${seed}`).toHaveLength(2);
      for (const e of finished(events, 'sender')) expect(e.event, `seed ${seed}`).toMatchObject({ condition: 0, delivery: 'complete' });
      expect(finished(events, 'sender'), `seed ${seed}`).toHaveLength(2);
    }
  });
});
