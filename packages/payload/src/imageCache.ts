import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from '@klgs/host/fs';
import { join } from '@klgs/host/path';
import { crc32 } from '@klgs/mission/crc32';
import type { ImageCatalogEntry, StoredAttitude, TargetId } from '@klgs/mission/api';

export interface ListedImage { imageId: number; length: number; crc32: number; capturedUtcMs: number; /** Mission time of the capture, where the ground knew the clock of the mission then. */ capturedMissionMs?: number }
interface CachedImage { imageId: number; length: number; crc32: number; capturedUtcMs: number | null; capturedMissionMs?: number; retrievedAtMs: number; attitude?: StoredAttitude }
interface Index { list: ListedImage[]; listedAtMs: number | null; images: CachedImage[] }

const hex32 = (v: number) => v.toString(16).padStart(8, '0');
const fileName = (imageId: number, crc: number) => `${imageId}-${hex32(crc)}.jpg`;

/**
 * Per-target store of verified retrieved images and of the last LIST_IMAGES result, on disk so that both survive
 * server restarts and sessions. An image is identified by id plus CRC-32: a reused id with different content is a
 * different entry. Files are re-verified (length and CRC-32) when the cache is opened.
 */
export class ImageCache {
  private dir: string;
  private idx: Index = { list: [], listedAtMs: null, images: [] };

  constructor(root: string, readonly target: TargetId) {
    this.dir = join(root, target);
    mkdirSync(this.dir, { recursive: true });
    const f = join(this.dir, 'index.json');
    if (existsSync(f)) {
      try {
        const j = JSON.parse(readFileSync(f, 'utf8')) as Index;
        this.idx.list = Array.isArray(j.list) ? j.list : [];
        this.idx.listedAtMs = j.listedAtMs ?? null;
        for (const im of Array.isArray(j.images) ? j.images : []) {
          const p = join(this.dir, fileName(im.imageId, im.crc32));
          if (!existsSync(p)) continue;
          const data = readFileSync(p);
          if (data.length === im.length && crc32(new Uint8Array(data)) === im.crc32) this.idx.images.push(im);
        }
      } catch { /* unreadable index: start empty, files are not trusted without it */ }
    }
  }

  private save() {
    const f = join(this.dir, 'index.json');
    writeFileSync(f + '.tmp', JSON.stringify(this.idx));
    renameSync(f + '.tmp', f);
  }

  /** Store a verified image (caller has checked length and CRC-32). */
  put(imageId: number, data: Uint8Array, crc: number, capturedUtcMs: number | null, nowMs: number, missionMs?: number) {
    writeFileSync(join(this.dir, fileName(imageId, crc)), data);
    this.idx.images = this.idx.images.filter((i) => !(i.imageId === imageId && i.crc32 === crc));
    const capturedMissionMs = missionMs ?? this.idx.list.find((l) => l.imageId === imageId && l.crc32 === crc && l.capturedUtcMs === capturedUtcMs)?.capturedMissionMs;
    this.idx.images.push({ imageId, length: data.length, crc32: crc, capturedUtcMs, ...(capturedMissionMs === undefined ? {} : { capturedMissionMs }), retrievedAtMs: nowMs });
    this.save();
  }

  /** Cached images whose attitude at capture has not been searched for yet (older index files have none), or only for [retryNone]. */
  needingAttitude(retryNone = false): CachedImage[] {
    return this.idx.images.filter((i) => !i.attitude || (retryNone && !i.attitude.found));
  }
  setAttitude(imageId: number, crc: number, a: StoredAttitude) {
    const im = this.idx.images.find((i) => i.imageId === imageId && i.crc32 === crc);
    if (!im) return;
    im.attitude = a; this.save();
  }

  /** [missionMs] gives the mission time of a capture, or null when unknown. What was found before stays: the clock may have been moved since. */
  setList(images: ListedImage[], nowMs: number, missionMs: (capturedUtcMs: number) => number | null = () => null) {
    const before = this.idx.list;
    this.idx.list = images.map((e) => {
      const same = (b: ListedImage | CachedImage) => b.imageId === e.imageId && b.crc32 === e.crc32 && b.capturedUtcMs === e.capturedUtcMs;
      const capturedMissionMs = before.find(same)?.capturedMissionMs ?? this.idx.images.find(same)?.capturedMissionMs ?? missionMs(e.capturedUtcMs) ?? undefined;
      return { imageId: e.imageId, length: e.length, crc32: e.crc32, capturedUtcMs: e.capturedUtcMs, ...(capturedMissionMs === undefined ? {} : { capturedMissionMs }) };
    });
    this.idx.listedAtMs = nowMs;
    // Same id and bytes but another capture time: a restarted craft reused the id for an identical picture. The cached
    // file is still right; its time and attitude at capture belong to the older picture, so take the new time and search again.
    for (const l of this.idx.list) {
      const im = this.idx.images.find((i) => i.imageId === l.imageId && i.crc32 === l.crc32);
      if (!im) continue;
      if (im.capturedUtcMs !== l.capturedUtcMs) { im.capturedUtcMs = l.capturedUtcMs; delete im.attitude; delete im.capturedMissionMs; }
      if (l.capturedMissionMs !== undefined) im.capturedMissionMs = l.capturedMissionMs;
    }
    this.save();
  }

  has(imageId: number, crc: number) { return this.idx.images.some((i) => i.imageId === imageId && i.crc32 === crc); }
  filePath(imageId: number, crc: number): string | null { return this.has(imageId, crc) ? join(this.dir, fileName(imageId, crc)) : null; }
  /** Newest cached copy of an id, for the legacy id-only route. */
  latestFor(imageId: number): CachedImage | null {
    return this.idx.images.filter((i) => i.imageId === imageId).sort((a, b) => b.retrievedAtMs - a.retrievedAtMs)[0] ?? null;
  }
  list(): ListedImage[] { return this.idx.list; }
  listedAtMs() { return this.idx.listedAtMs; }

  /** Every image the craft last reported plus every cached one, newest first. */
  catalog(): ImageCatalogEntry[] {
    const out = new Map<string, ImageCatalogEntry>();
    const key = (id: number, crc: number) => `${id}/${hex32(crc)}`;
    for (const l of this.idx.list) {
      const r = this.has(l.imageId, l.crc32);
      out.set(key(l.imageId, l.crc32), {
        imageId: l.imageId, length: l.length, crc32Hex: hex32(l.crc32), capturedUtcMs: l.capturedUtcMs, capturedMissionMs: l.capturedMissionMs ?? null, onBoard: true, retrieved: r,
        url: r ? `/api/image/${this.target}/${l.imageId}/${hex32(l.crc32)}` : null,
        attitude: this.idx.images.find((i) => i.imageId === l.imageId && i.crc32 === l.crc32)?.attitude ?? null,
      });
    }
    for (const c of this.idx.images) {
      const k = key(c.imageId, c.crc32);
      if (out.has(k)) continue;
      out.set(k, {
        imageId: c.imageId, length: c.length, crc32Hex: hex32(c.crc32), capturedUtcMs: c.capturedUtcMs, capturedMissionMs: c.capturedMissionMs ?? null, onBoard: false, retrieved: true,
        url: `/api/image/${this.target}/${c.imageId}/${hex32(c.crc32)}`, attitude: c.attitude ?? null,
      });
    }
    return [...out.values()].sort((a, b) => (b.capturedUtcMs ?? 0) - (a.capturedUtcMs ?? 0) || b.imageId - a.imageId);
  }

  /** Retrieved capture time when the list did not give one. */
  capturedFor(imageId: number, crc: number): number | null {
    return this.idx.list.find((l) => l.imageId === imageId && l.crc32 === crc)?.capturedUtcMs ?? null;
  }
}
