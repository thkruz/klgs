import dictionary from '../protocol/dictionary.json';
import { toHex } from './codec';
import type { Packet } from './codec';

/**
 * Packet layouts from protocol/dictionary.json ("packetLayouts"), expanded into flat item lists for the packet viewer and the handbook, and
 * the reading of one item from raw bytes. Pure functions shared by the ground server and the web console.
 */

export type ItemType = 'u8' | 'u16' | 'u32' | 'u64' | 'f32' | 'bytes';
export const TYPE_SIZE: Record<ItemType, number> = { u8: 1, u16: 2, u32: 4, u64: 8, f32: 4, bytes: 0 };
/** Primary header 6 bytes plus the 9-byte telemetry secondary header. */
export const TM_DATA_START = 15;

export interface LayoutItem {
  /** Mnemonic, e.g. BATT_V or BATT_V.physical */
  id: string;
  /** Items of one repeated record share a group (the channel id). */
  group?: string;
  /** Byte offset in the application data (after the secondary header). */
  off: number;
  type: ItemType;
  /** Path into the decoded packet object, e.g. channels.0.effective */
  path: string;
  unit?: string;
  enum?: string;
  /** Flag bit within the byte at off */
  bit?: number;
  hex?: boolean;
  /** Dictionary id whose limits row applies to this item */
  lim?: string;
  optional?: string;
  when?: { path: string; eq: string };
  desc: string;
}

interface RawItem { id: string; off: number; t: ItemType; path: string; unit?: string; enum?: string; bit?: number; hex?: boolean; lim?: string; group?: string; optional?: string; when?: { path: string; eq: string }; desc: string; rel?: 'end' }
interface RawRepeat { repeat: 'channels'; base: number; stride: number; items: RawItem[] }
type RawEntry = RawItem | RawRepeat;
const dict = dictionary as unknown as {
  channels: { id: string; unit: string; index: number }[];
  packetLayouts: Record<string, { description: string; items: RawEntry[] }>;
  apids: Record<string, { name: string; type: string; rateHz: number | null }>;
};

export const DICT_CHANNELS = dict.channels;
export const MAX_CHANNELS = dict.channels.length;

/** Telemetry APIDs that have a layout, in numeric order. */
export const TM_APIDS: number[] = Object.keys(dict.packetLayouts).map(Number).sort((a, b) => a - b);
export const apidName = (apid: number): string => dict.apids[String(apid)]?.name ?? `APID ${apid}`;
export const apidRateHz = (apid: number): number | null => dict.apids[String(apid)]?.rateHz ?? null;
export const layoutDescription = (apid: number): string => dict.packetLayouts[String(apid)]?.description ?? '';

const unitOf = (u: string) => (u === 'degC' ? '\u00b0C' : u);
const fill = (s: string | undefined, vars: Record<string, string>) => (s === undefined ? undefined : s.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? ''));

/** The items of one packet type. channels: how many channel records the packet carries (7, or 6 in an old log); defaults to all. */
export function expandLayout(apid: number, channels: number = MAX_CHANNELS): LayoutItem[] {
  const lay = dict.packetLayouts[String(apid)];
  if (!lay) return [];
  const out: LayoutItem[] = [];
  let endOfRepeat = 0;
  const push = (r: RawItem, off: number, vars: Record<string, string> = {}) => {
    const it: LayoutItem = { id: fill(r.id, vars)!, off, type: r.t, path: fill(r.path, vars)!, desc: fill(r.desc, vars)! };
    const unit = fill(r.unit, vars); if (unit) it.unit = unitOf(unit);
    if (r.group) it.group = fill(r.group, vars);
    for (const k of ['enum', 'bit', 'hex', 'optional', 'when'] as const) if (r[k] !== undefined) (it as any)[k] = r[k];
    const lim = fill(r.lim, vars); if (lim) it.lim = lim;
    out.push(it);
  };
  for (const e of lay.items) {
    if ('repeat' in e) {
      for (let i = 0; i < channels; i++) {
        const c = dict.channels[i];
        const vars = { i: String(i), id: c.id, unit: c.unit };
        for (const r of e.items) push(r, e.base + i * e.stride + r.off, vars);
      }
      endOfRepeat = e.base + channels * e.stride;
    } else if (e.rel === 'end') push(e, endOfRepeat + e.off);
    else push(e, e.off);
  }
  return out;
}

export function getPath(obj: unknown, path: string): unknown {
  let cur: any = obj;
  for (const part of path.split('.')) { if (cur === null || cur === undefined) return undefined; cur = cur[part]; }
  return cur;
}

export interface ItemValue {
  item: LayoutItem;
  /** False when the item is not in this packet (optional block missing, short packet, or its payload kind not present). */
  present: boolean;
  /** Decoded value from the packet object; null encodes a float NaN. */
  value: number | boolean | string | null;
  /** Value read straight from the raw bytes with the layout (type, offset, bit); null for NaN. For a bytes item, the byte count. */
  raw: number | null;
  /** Absolute byte range in the whole packet, for highlighting. */
  start: number;
  end: number;
  enumText?: string;
}

const enums = (dictionary as unknown as { enums: Record<string, Record<string, string>> }).enums;
export const enumText = (name: string, v: number): string | undefined => enums[name]?.[String(v)];

function readRaw(b: Uint8Array, at: number, t: ItemType, bit?: number): number | null {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  switch (t) {
    case 'u8': { const v = dv.getUint8(at); return bit === undefined ? v : (v >> bit) & 1; }
    case 'u16': return dv.getUint16(at, false);
    case 'u32': return dv.getUint32(at, false);
    case 'u64': return dv.getUint32(at, false) * 4294967296 + dv.getUint32(at + 4, false);
    case 'f32': { const v = dv.getFloat32(at, false); return Number.isNaN(v) ? null : v; }
    case 'bytes': return b.length - at;
  }
}

/** Every item of a telemetry packet with its decoded value and the value read from the raw bytes. Items not in the packet have present false. */
export function itemValues(apid: number, packet: Packet, bytes: Uint8Array): ItemValue[] {
  const channels = packet.kind === 'housekeeping' ? packet.channels.length : MAX_CHANNELS;
  return expandLayout(apid, channels).map((item) => {
    const start = TM_DATA_START + item.off;
    const size = item.type === 'bytes' ? Math.max(0, bytes.length - start) : TYPE_SIZE[item.type];
    const whenOk = !item.when || getPath(packet, item.when.path) === item.when.eq;
    const present = whenOk && start + (item.type === 'bytes' ? 0 : size) <= bytes.length;
    if (!present) return { item, present: false, value: null, raw: null, start, end: start };
    const dv = getPath(packet, item.path);
    let value: number | boolean | string | null;
    if (item.type === 'bytes') value = (typeof dv === 'string' ? dv.length / 2 : null);
    else if (typeof dv === 'number' || typeof dv === 'boolean') value = dv;
    else value = null;
    const raw = readRaw(bytes, start, item.type, item.bit);
    const iv: ItemValue = { item, present, value, raw, start, end: start + size };
    if (item.enum && typeof value === 'number') iv.enumText = enumText(item.enum, value);
    return iv;
  });
}

/** Packet bytes as hex, for the http endpoint. */
export const bytesToHex = toHex;
