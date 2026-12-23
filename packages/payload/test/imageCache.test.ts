import { mkdtempSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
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
