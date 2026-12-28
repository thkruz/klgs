import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ImageCache } from '../src/imageCache';
import { crc32 } from '@klgs/mission/crc32';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'klsat-cache-')); dirs.push(d); return d; };
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) & 255);

describe('ImageCache', () => {
  it('breaks capture-time ties by descending image id and retries only unresolved attitudes', () => {
    const cache = new ImageCache(tmp(), 'sim');
    const data = bytes(20, 3), crc = crc32(data);
    for (const id of [1, 2]) cache.put(id, data, crc, 1000, 1100);
    cache.setAttitude(1, crc, { found: true, q: [1, 0, 0, 0], sampleUtcMs: 1000, offsetMs: 0, session: 's' });
    cache.setAttitude(2, crc, { found: false, reason: 'no-telemetry', searchedAtMs: 1100, sessionsSearched: 1 });
    expect(cache.catalog().map((i) => i.imageId)).toEqual([2, 1]);
    expect(cache.needingAttitude()).toEqual([]);
    expect(cache.needingAttitude(true).map((i) => i.imageId)).toEqual([2]);
  });

  it('discards a wrong indexed length even when the file still matches its CRC', () => {
    const root = tmp(), data = bytes(20, 7);
    new ImageCache(root, 'sim').put(1, data, crc32(data), 1000, 1100);
    const file = join(root, 'sim', 'index.json');
    const index = JSON.parse(readFileSync(file, 'utf8'));
    index.images[0].length++;
    writeFileSync(file, JSON.stringify(index));
    expect(new ImageCache(root, 'sim').catalog()).toEqual([]);
  });

  it('keeps a verified image across a new instance and lists newest first', () => {
    const root = tmp(); const a = bytes(500, 1); const b = bytes(400, 2);
    const c1 = new ImageCache(root, 'sim');
    c1.put(1, a, crc32(a), 1000, 5000); c1.put(2, b, crc32(b), 2000, 5000);
    const c2 = new ImageCache(root, 'sim');
    const cat = c2.catalog();
    expect(cat.map((e) => e.imageId)).toEqual([2, 1]);
    expect(cat.every((e) => e.retrieved && e.url?.startsWith(`/api/image/sim/${e.imageId}/`))).toBe(true);
  });
  it('separates a reused image id with different content by CRC and merges the craft list', () => {
    const root = tmp(); const a = bytes(300, 3); const b = bytes(300, 9);
    const c = new ImageCache(root, 'sim');
    c.put(1, a, crc32(a), 1000, 1); c.put(1, b, crc32(b), 3000, 2);
    expect(c.catalog().filter((e) => e.imageId === 1).length).toBe(2);
    c.setList([{ imageId: 7, length: 10, crc32: 0x1234, capturedUtcMs: 9000 }], 3);
    const e7 = c.catalog().find((e) => e.imageId === 7)!;
    expect(e7).toMatchObject({ onBoard: true, retrieved: false, url: null });
  });
  it('drops a cached file that was altered on disk', () => {
    const root = tmp(); const a = bytes(300, 5);
    const c1 = new ImageCache(root, 'phone'); c1.put(4, a, crc32(a), 1, 1);
    const dir = join(root, 'phone'); const f = readdirSync(dir).find((x) => x.endsWith('.jpg'))!;
    writeFileSync(join(dir, f), bytes(300, 6));
    expect(new ImageCache(root, 'phone').catalog().filter((e) => e.retrieved).length).toBe(0);
  });

  it('a reused id with identical bytes takes the new capture time and has its attitude searched again', () => {
    const dir = mkdtempSync(join(tmpdir(), 'klsat-reuse-'));
    try {
      const c = new ImageCache(dir, 'sim'); const data = Uint8Array.from({ length: 50 }, (_, i) => i); const crc = crc32(data);
      const entry = (capturedUtcMs: number) => ({ imageId: 1, length: 50, crc32: crc, capturedUtcMs });
      c.put(1, data, crc, 1000, 1100);
      c.setAttitude(1, crc, { found: false, reason: 'no-telemetry', searchedAtMs: 1100, sessionsSearched: 1 });
      c.setList([entry(1000)], 1200);
      expect(c.needingAttitude()).toHaveLength(0);
      c.setList([entry(9000)], 9100);
      expect(c.needingAttitude().map((i) => i.capturedUtcMs)).toEqual([9000]);
      expect(c.catalog()[0]).toMatchObject({ retrieved: true, capturedUtcMs: 9000, attitude: null });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('keeps the mission time a picture had when it was first listed, also after a restart and after the craft deleted it', () => {
    const dir = tmp(); const data = bytes(50, 4); const crc = crc32(data);
    const entry = (capturedUtcMs: number) => ({ imageId: 1, length: 50, crc32: crc, capturedUtcMs });
    const c = new ImageCache(dir, 'sim');
    c.setList([entry(1000)], 1200, (ms) => ms + 5_000_000); c.put(1, data, crc, 1000, 1300);
    c.setList([entry(1000)], 1400, (ms) => ms + 9_000_000);
    expect(c.catalog()[0]).toMatchObject({ capturedUtcMs: 1000, capturedMissionMs: 5_001_000 });
    const again = new ImageCache(dir, 'sim'); again.setList([], 1500);
    expect(again.catalog()[0]).toMatchObject({ onBoard: false, capturedMissionMs: 5_001_000 });
    again.setList([entry(1000)], 1550, (ms) => ms + 9_000_000);
    expect(again.catalog()[0]).toMatchObject({ onBoard: true, capturedMissionMs: 5_001_000 });
    again.setList([entry(2000)], 1600);
    expect(again.catalog()[0]).toMatchObject({ capturedUtcMs: 2000, capturedMissionMs: null });
    again.setList([entry(2000)], 1700, (ms) => ms + 1);
    expect(again.catalog()[0]).toMatchObject({ capturedMissionMs: 2001 });
  });
});

describe('retrieval across repeated image identifiers', () => {
  it('keeps the newest retrieval per id while exact routes still serve each verified copy', () => {
    const root = tmp(), c = new ImageCache(root, 'sim');
    const a = bytes(12, 1), b = bytes(12, 2), x = crc32(a), y = crc32(b);
    c.put(4, a, x, 5000, 6000);
    c.put(4, b, y, 3000, 7000);
    c.put(5, a, x, 4000, 8000);
    const again = new ImageCache(root, 'sim');
    expect(again.latestFor(4)).toMatchObject({ crc32: y, retrievedAtMs: 7000 });
    expect(again.latestFor(6)).toBeNull();
    expect(again.filePath(5, y)).toBeNull();
    expect(again.filePath(6, x)).toBeNull();
    expect(new Uint8Array(readFileSync(again.filePath(4, x)!))).toEqual(a);
    expect(new Uint8Array(readFileSync(again.filePath(4, y)!))).toEqual(b);
    again.put(4, a, x, 9000, 9500, 0);
    expect(again.latestFor(4)).toMatchObject({ retrievedAtMs: 9500, capturedMissionMs: 0 });
    expect(again.needingAttitude()).toHaveLength(3);
    expect(again.catalog().map((e) => e.capturedUtcMs)).toEqual([9000, 4000, 3000]);
  });

  it('matches capture times and attitudes by both id and CRC after a restart', () => {
    const root = tmp(), c = new ImageCache(root, 'sim');
    const data = bytes(20, 4), crc = crc32(data), other = crc32(bytes(20, 5));
    const listed = { imageId: 3, crc32: crc, capturedUtcMs: 3000, length: 20 };
    const attitude = { found: true as const, q: [1, 0, 0, 0] as [number, number, number, number], sampleUtcMs: 3000, offsetMs: 0, session: 's' };
    c.put(4, data, crc, 1000, 4000);
    c.put(3, data, crc, 3000, 5000);
    c.setList([{ ...listed, imageId: 4, capturedUtcMs: 1000 }, { ...listed, crc32: other, capturedUtcMs: 2000 }, listed], 6000);
    c.setAttitude(3, crc, attitude);
    c.setAttitude(3, other, { found: false, reason: 'no-telemetry', searchedAtMs: 6100, sessionsSearched: 1 });
    const again = new ImageCache(root, 'sim');
    expect(again.listedAtMs()).toBe(6000);
    expect(again.list()).toHaveLength(3);
    expect(again.capturedFor(3, crc)).toBe(3000);
    expect(again.capturedFor(3, other)).toBe(2000);
    expect(again.capturedFor(4, other)).toBeNull();
    expect(again.catalog()).toMatchObject([
      { imageId: 3, attitude, url: '/api/image/sim/3/' + crc.toString(16).padStart(8, '0') },
      { imageId: 3, attitude: null, url: null },
      { imageId: 4, attitude: null, capturedUtcMs: 1000 },
    ]);
    again.setList([], 7000);
    expect(new ImageCache(root, 'sim').catalog()[0]).toMatchObject({ attitude, onBoard: false });
  });

  it('inherits mission time only for the same capture and respects an explicit zero', () => {
    const root = tmp(), c = new ImageCache(root, 'sim');
    const a = bytes(10, 1), b = bytes(10, 2), x = crc32(a), y = crc32(b);
    c.setList([{ imageId: 1, length: 10, crc32: x, capturedUtcMs: 2000 }], 4000, () => 77);
    c.put(2, a, x, 2000, 4100);
    c.put(1, b, y, 2000, 4200);
    c.put(1, a, x, 3000, 4300);
    expect(c.needingAttitude().map((i) => i.capturedMissionMs)).toEqual([undefined, undefined, undefined]);
    c.put(1, a, x, 2000, 4400);
    expect(c.latestFor(1)?.capturedMissionMs).toBe(77);
    c.put(1, a, x, 2000, 4500, 0);
    expect(new ImageCache(root, 'sim').latestFor(1)?.capturedMissionMs).toBe(0);
  });
});
