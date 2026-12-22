import type { ConsolePosition, Role, TargetId } from './api';

/** Ground station interface statistics: one record per craft link (phone, simulator), plus a count of connected consoles. */

export type AddressClass = 'USB (adb reverse)' | 'Wi-Fi LAN' | 'loopback' | 'other';
export type ConnState = 'never' | 'connected' | 'disconnected';

export const APID_NAMES: Record<number, string> = { 1: 'Housekeeping', 2: 'Sensors', 3: 'Attitude', 5: 'Other', 8: 'Image chunk', 9: 'Verification', 10: 'GPS' };

const RATE_WINDOW_MS = 10000;
const ERR_WINDOW_MS = 60000;
const TREND_LEN = 30;
const TREND_STEP_MS = 1000;

/**
 * The class of a remote address, never the address itself. A phone on a loopback connection is reached through `adb reverse`
 * (the phone's traffic arrives from the USB tunnel on the host's loopback); the simulator on loopback is just local.
 */
export function classifyAddress(addr: string | undefined, target: TargetId): AddressClass {
  const a = (addr ?? '').replace(/^::ffff:/i, '').toLowerCase();
  if (a === '127.0.0.1' || a === '::1') return target === 'phone' ? 'USB (adb reverse)' : 'loopback';
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(a);
  if (m) {
    const o1 = Number(m[1]), o2 = Number(m[2]);
    if (o1 === 10 || (o1 === 192 && o2 === 168) || (o1 === 172 && o2 >= 16 && o2 <= 31) || (o1 === 169 && o2 === 254)) return 'Wi-Fi LAN';
    return 'other';
  }
  if (a.startsWith('fe80:') || a.startsWith('fd') || a.startsWith('fc')) return 'Wi-Fi LAN';
  return 'other';
}

export interface ApidView { apid: number; name: string; count: number; rateHz: number; lastMs: number | null }
export interface InterfaceView {
  target: TargetId;
  state: ConnState;
  sinceMs: number | null;
  lastDisconnectMs: number | null;
  lastDisconnectReason: string | null;
  reconnects: number;
  bytesRx: number; packetsRx: number; bytesTx: number; commandsTx: number;
  frameErrors: number; errorsLastMinute: number;
  lastPacketMs: number | null;
  rateHz: number;
  trend: number[];
  apids: ApidView[];
  build: string | null; protocol: number | null; device: string | null;
  address: AddressClass | null;
}
export interface ConsoleCounts { total: number; byRole: Record<Role, number>; byPosition: Partial<Record<ConsolePosition, number>> }
export interface InterfacesView { targets: InterfaceView[]; consoles: ConsoleCounts }

interface ApidState { count: number; lastMs: number | null; recent: number[] }
interface Rec {
  state: ConnState; sinceMs: number | null; lastDisconnectMs: number | null; lastDisconnectReason: string | null; pendingReason: string | null;
  connections: number;
  bytesRx: number; packetsRx: number; bytesTx: number; commandsTx: number;
  errors: number; errorTimes: number[];
  lastPacketMs: number | null;
  apids: Map<number, ApidState>;
  recentAll: number[];
  trend: number[]; lastSampleMs: number; lastSampleTotal: number;
  build: string | null; protocol: number | null; device: string | null;
  address: AddressClass | null;
}

const blank = (): Rec => ({
  state: 'never', sinceMs: null, lastDisconnectMs: null, lastDisconnectReason: null, pendingReason: null, connections: 0,
  bytesRx: 0, packetsRx: 0, bytesTx: 0, commandsTx: 0, errors: 0, errorTimes: [], lastPacketMs: null,
  apids: new Map(), recentAll: [], trend: [], lastSampleMs: 0, lastSampleTotal: 0,
  build: null, protocol: null, device: null, address: null,
});

const trim = (a: number[], from: number) => { let i = 0; while (i < a.length && a[i] < from) i++; if (i) a.splice(0, i); };

export class InterfaceStats {
  private r: Record<TargetId, Rec> = { bench: blank(), hackrf: blank(), sim: blank(), phone: blank(), replay: blank() };
  constructor(private now: () => number) {}

  opened(t: TargetId, address: AddressClass) {
    const r = this.r[t], now = this.now();
    r.connections++;
    r.state = 'connected'; r.sinceMs = now; r.address = address; r.pendingReason = null;
    r.build = null; r.protocol = null; r.device = null;
    r.lastSampleMs = now; r.lastSampleTotal = r.packetsRx;
  }
  /** The link closed. The reason is the one noted before the close (disconnect button), else the supplied one, else unknown. */
  closed(t: TargetId, reason?: string) {
    const r = this.r[t];
    if (r.state !== 'connected') return;
    r.state = 'disconnected'; r.sinceMs = null; r.lastDisconnectMs = this.now();
    r.lastDisconnectReason = r.pendingReason ?? reason ?? null; r.pendingReason = null;
  }
  noteReason(t: TargetId, reason: string) { this.r[t].pendingReason = reason; }
  hello(t: TargetId, hello: any) {
    const r = this.r[t], d = hello?.device;
    r.build = typeof hello?.build === 'string' ? hello.build.slice(0, 40) : null;
    r.protocol = typeof hello?.protocol === 'number' ? hello.protocol : null;
    r.device = d && typeof d.model === 'string' ? `${typeof d.manufacturer === 'string' ? d.manufacturer.trim().slice(0, 40) + ' ' : ''}${d.model.trim().slice(0, 40)}`.trim() : null;
  }
  /** A decoded packet of [bytes] bytes on APID [apid]. */
  packet(t: TargetId, apid: number, bytes: number) {
    const r = this.r[t], now = this.now();
    r.bytesRx += bytes; r.packetsRx++; r.lastPacketMs = now; r.recentAll.push(now);
    let a = r.apids.get(apid);
    if (!a) { a = { count: 0, lastMs: null, recent: [] }; r.apids.set(apid, a); }
    a.count++; a.lastMs = now; a.recent.push(now);
    if (a.recent.length > 2000) trim(a.recent, now - RATE_WINDOW_MS);
    if (r.recentAll.length > 4000) trim(r.recentAll, now - RATE_WINDOW_MS);
  }
  /** A frame that failed to decode (CRC or structure). */
  frameError(t: TargetId, bytes: number) {
    const r = this.r[t], now = this.now();
    r.bytesRx += bytes; r.errors++; r.errorTimes.push(now);
    if (r.errorTimes.length > 500) trim(r.errorTimes, now - ERR_WINDOW_MS);
  }
  tx(t: TargetId, bytes: number, command: boolean) { const r = this.r[t]; r.bytesTx += bytes; if (command) r.commandsTx++; }
  /** Zero the counters and rates. Connection state, reconnect count and the craft's identity stay. */
  reset(t: TargetId) {
    const r = this.r[t];
    r.bytesRx = 0; r.packetsRx = 0; r.bytesTx = 0; r.commandsTx = 0; r.errors = 0; r.errorTimes = []; r.lastPacketMs = null;
    r.apids = new Map(); r.recentAll = []; r.trend = []; r.lastSampleMs = this.now(); r.lastSampleTotal = 0;
  }
  state(t: TargetId): ConnState { return this.r[t].state; }

  private sample(r: Rec, now: number) {
    if (r.lastSampleMs === 0) { r.lastSampleMs = now; r.lastSampleTotal = r.packetsRx; return; }
    const dt = now - r.lastSampleMs;
    if (dt < TREND_STEP_MS) return;
    r.trend.push(Math.max(0, (r.packetsRx - r.lastSampleTotal) / (dt / 1000)));
    if (r.trend.length > TREND_LEN) r.trend.shift();
    r.lastSampleMs = now; r.lastSampleTotal = r.packetsRx;
  }
  private rate(times: number[], now: number, r: Rec): number {
    const span = Math.min(RATE_WINDOW_MS, r.sinceMs !== null ? Math.max(1000, now - r.sinceMs) : RATE_WINDOW_MS);
    let n = 0;
    for (let i = times.length - 1; i >= 0 && times[i] >= now - RATE_WINDOW_MS; i--) n++;
    return n / (span / 1000);
  }

  view(consoles: { role: Role; position: ConsolePosition }[]): InterfacesView {
    const now = this.now();
    const targets = (['phone', 'sim'] as TargetId[]).map((t): InterfaceView => {
      const r = this.r[t];
      this.sample(r, now);
      trim(r.errorTimes, now - ERR_WINDOW_MS);
      trim(r.recentAll, now - RATE_WINDOW_MS);
      const apids = [...r.apids.entries()].sort((a, b) => a[0] - b[0]).map(([apid, a]) => {
        trim(a.recent, now - RATE_WINDOW_MS);
        return { apid, name: APID_NAMES[apid] ?? `APID ${apid}`, count: a.count, rateHz: this.rate(a.recent, now, r), lastMs: a.lastMs };
      });
      return {
        target: t, state: r.state, sinceMs: r.sinceMs, lastDisconnectMs: r.lastDisconnectMs, lastDisconnectReason: r.lastDisconnectReason,
        reconnects: Math.max(0, r.connections - 1),
        bytesRx: r.bytesRx, packetsRx: r.packetsRx, bytesTx: r.bytesTx, commandsTx: r.commandsTx,
        frameErrors: r.errors, errorsLastMinute: r.errorTimes.length, lastPacketMs: r.lastPacketMs,
        rateHz: r.state === 'connected' ? this.rate(r.recentAll, now, r) : 0, trend: [...r.trend], apids,
        build: r.build, protocol: r.protocol, device: r.device, address: r.address,
      };
    });
    const byRole: Record<Role, number> = { operator: 0, instructor: 0 };
    const byPosition: Partial<Record<ConsolePosition, number>> = {};
    for (const c of consoles) { byRole[c.role]++; byPosition[c.position] = (byPosition[c.position] ?? 0) + 1; }
    return { targets, consoles: { total: consoles.length, byRole, byPosition } };
  }
}
