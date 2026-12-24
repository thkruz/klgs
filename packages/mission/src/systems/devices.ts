// Device profiles and the three limit layers of the Systems tab: craft profile, then device profile, then instructor override.
// Pure apart from loadDeviceProfiles (reads profiles/devices/*.json once). Later layers override earlier ones per mnemonic and per field.
import { readdirSync, readFileSync } from '@klgs/host/fs';
import { join } from '@klgs/host/path';
import type { Limits } from './limits';

export type LimitLayer = 'craft' | 'device' | 'override';

export interface DeviceProfile {
  id: string;
  displayName: string;
  /** "manufacturer/model" strings, compared case-insensitively and in full (no partial match). Empty for the generic profile. */
  match: string[];
  limits: Record<string, Limits>;
  /** Other per-phone facts. Free form; nothing reads it yet (see the notes in the result file). */
  hardware: Record<string, unknown>;
}

export interface ReportedDevice { manufacturer: string; model: string }

export const GENERIC_ID = 'generic';

const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();
const key = (manufacturer: string, model: string) => `${norm(manufacturer)}/${norm(model)}`;

/** Read every *.json in [dir]. Throws on a file without an id, or on a duplicate id or match string, so a bad profile fails at start. */
export function loadDeviceProfiles(dir: string): DeviceProfile[] {
  const out: DeviceProfile[] = [];
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
    const j = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    out.push(parseDeviceProfile(j, f));
  }
  checkProfiles(out);
  return out;
}

export function parseDeviceProfile(j: any, where = 'device profile'): DeviceProfile {
  if (!j || typeof j.id !== 'string' || !j.id) throw new Error(`${where}: id missing`);
  if (!Array.isArray(j.match ?? [])) throw new Error(`${where}: match must be a list`);
  return {
    id: j.id, displayName: typeof j.displayName === 'string' ? j.displayName : j.id,
    match: (j.match ?? []).map(String), limits: j.limits && typeof j.limits === 'object' ? j.limits : {},
    hardware: j.hardware && typeof j.hardware === 'object' ? j.hardware : {},
  };
}

export function checkProfiles(ps: DeviceProfile[]): void {
  const ids = new Set<string>(); const keys = new Map<string, string>();
  for (const p of ps) {
    if (ids.has(p.id)) throw new Error(`duplicate device id ${p.id}`);
    ids.add(p.id);
    for (const m of p.match) {
      const k = norm(m);
      if (keys.has(k)) throw new Error(`match "${m}" is in both ${keys.get(k)} and ${p.id}`);
      keys.set(k, p.id);
    }
  }
  if (!ids.has(GENERIC_ID)) throw new Error('profiles/devices needs a generic.json');
}

export interface ResolvedDevice {
  profile: DeviceProfile;
  /** True when the reported model matched a profile; false for the generic fallback (nothing reported, or an unknown model). */
  exact: boolean;
  reported: ReportedDevice | null;
}

/** Profile for the reported model; unknown or not reported gives generic. */
export function resolveDevice(profiles: DeviceProfile[], reported: ReportedDevice | null | undefined): ResolvedDevice {
  const generic = profiles.find((p) => p.id === GENERIC_ID);
  if (!generic) throw new Error('no generic device profile');
  if (reported && typeof reported.manufacturer === 'string' && typeof reported.model === 'string') {
    const k = key(reported.manufacturer, reported.model);
    const hit = profiles.find((p) => p.id !== GENERIC_ID && p.match.some((m) => norm(m) === k));
    if (hit) return { profile: hit, exact: true, reported };
    return { profile: generic, exact: false, reported };
  }
  return { profile: generic, exact: false, reported: null };
}

/** The reported device from a hello message, or null when absent or malformed. Strings are trimmed and cut to 64 characters. */
export function deviceFromHello(hello: any): ReportedDevice | null {
  const d = hello?.device;
  if (!d || typeof d.manufacturer !== 'string' || typeof d.model !== 'string') return null;
  const m = d.manufacturer.trim().slice(0, 64), n = d.model.trim().slice(0, 64);
  return m || n ? { manufacturer: m, model: n } : null;
}

const THRESHOLDS = ['redLow', 'yellowLow', 'yellowHigh', 'redHigh'] as const;

export interface EffectiveLimits { limits: Limits | null; from: LimitLayer | null }

/**
 * One row's limits: craft, then device, then override, each field of a later layer replacing the same field of an earlier one
 * (a null removes a threshold). [from] is the highest layer that set a threshold; null when the row has none.
 */
export function mergeLimits(craft: Limits | null | undefined, device: Limits | null | undefined, override: Limits | null | undefined): EffectiveLimits {
  const layers: [LimitLayer, Limits | null | undefined][] = [['craft', craft], ['device', device], ['override', override]];
  let out: Limits | null = null; let from: LimitLayer | null = null;
  for (const [name, l] of layers) {
    if (!l) continue;
    out = { ...(out ?? {}), ...l };
    if (THRESHOLDS.some((k) => k in l)) from = name;
  }
  return { limits: out, from };
}

export function parseOverride(text: string | undefined): Record<string, Limits> {
  return text ? JSON.parse(text) : {};
}
