import { writePcapng } from '@klgs/packet-capture';
import type { NetworkSpec, SiteFrame } from './types';

export interface CaptureOptions {
  /** Most memory for the frames, in bytes. The oldest frames go first. Default 64 MiB. */
  maxBytes?: number;
}

export interface CaptureExport {
  /** Shown by Wireshark as the comment of the file. */
  comment?: string;
  /** Sites to export, each as an interface of its own. Default all. */
  sites?: readonly string[];
  /** First and last time to export, both included, in milliseconds since 1970. Default everything that was kept. */
  fromMs?: number;
  toMs?: number;
  /**
   * Lines of TLS key logs, for example from `tlsKeyLog` of `@klgs/ground-tls`. Whoever gets the file can then read those sessions, so
   * they are never added by themselves.
   */
  tlsKeyLog?: readonly string[];
}

/** Memory of a frame apart from its bytes, roughly. */
const FRAME_COST = 100;
const toNs = (ms: number): bigint => {
  if (!Number.isFinite(ms)) throw new RangeError(`not a time: ${ms}`);
  return BigInt(Math.round(ms * 1000)) * 1000n;
};

/** Keeps the frames of a network and writes them to one PCAPNG file. Pass `record` as `onFrame`. */
export class NetworkCapture {
  /** Null where a frame is gone, so that its memory is free at once. */
  private frames: (SiteFrame | null)[] = [];
  /** Number of places at the start of the list that are null. */
  private gone = 0;
  private bytes = 0;
  /** The latest time of a dropped frame, for each site. A network that was restored can have gone back in time. */
  private readonly lastGoneNs = new Map<string, bigint>();
  private readonly maxBytes: number;

  constructor(private readonly spec: Pick<NetworkSpec, 'sites' | 'machines'>, options: CaptureOptions = {}) {
    this.maxBytes = options.maxBytes ?? 64 * 1024 * 1024;
    if (!(this.maxBytes > 0)) throw new RangeError(`not a size: ${this.maxBytes}`);
  }

  readonly record = (frame: SiteFrame): void => {
    this.frames.push(frame);
    this.bytes += frame.data.length + FRAME_COST;
    while (this.bytes > this.maxBytes) {
      const old = this.frames[this.gone]!, last = this.lastGoneNs.get(old.site);
      this.frames[this.gone++] = null;
      this.bytes -= old.data.length + FRAME_COST;
      if (last === undefined || old.timeNs > last) this.lastGoneNs.set(old.site, old.timeNs);
    }
    // Removing the first frame of a long list each time would be slow.
    if (this.gone > 1000 && this.gone * 2 > this.frames.length) { this.frames = this.frames.slice(this.gone); this.gone = 0; }
  };

  /** Number of frames kept now. */
  get size(): number { return this.frames.length - this.gone; }

  /** A PCAPNG file with the frames in time order and the names of the machines. */
  export(o: CaptureExport = {}): Uint8Array {
    const sites = [...new Set(o.sites ?? this.spec.sites.map((s) => s.id))];
    for (const id of sites) if (!this.spec.sites.some((s) => s.id === id)) throw new RangeError(`no such site: ${id}`);
    if (!sites.length) throw new RangeError('name at least one site');
    const from = o.fromMs === undefined ? null : toNs(o.fromMs), to = o.toMs === undefined ? null : toNs(o.toMs);
    if (from !== null && to !== null && from > to) throw new RangeError('the export ends before it starts');
    const packets = this.frames.filter((f) => f !== null)
      .filter((f) => sites.includes(f.site) && (from === null || f.timeNs >= from) && (to === null || f.timeNs <= to))
      .sort((a, b) => (a.timeNs < b.timeNs ? -1 : a.timeNs > b.timeNs ? 1 : 0))
      .map((f) => ({ timeNs: f.timeNs, data: f.data, interfaceId: sites.indexOf(f.site) }));
    const comments = o.comment ? [o.comment] : [];
    // A reader must be able to tell a quiet network from missing frames.
    const goneNs = sites.reduce<bigint | null>((max, id) => { const t = this.lastGoneNs.get(id); return t !== undefined && (max === null || t > max) ? t : max; }, null);
    if (goneNs !== null && (from === null || from <= goneNs)) {
      // Rounded up to the millisecond, so that no missing frame is later than it says.
      comments.push(`Incomplete: some frames up to ${new Date(Number((goneNs + 999_999n) / 1_000_000n)).toISOString()} were not kept.`);
    }
    const keys = [...new Set(o.tlsKeyLog ?? [])];
    return writePcapng({
      comments, application: '@klgs/ground-network',
      interfaces: sites.map((name) => ({ name, description: `Local network of the site ${name}` })),
      names: this.spec.machines.filter((m) => sites.includes(m.site)).map((m) => ({ ip: m.ip, names: [m.name ?? m.id] })),
      ...(keys.length ? { tlsKeyLog: `${keys.join('\n')}\n` } : {}),
      packets,
    });
  }
}
