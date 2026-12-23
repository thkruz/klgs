/** The KLSAT telemetry: which packets carry it, what a housekeeping frame says about the link, and codes in words. */
import type { Autonomy, CraftEquipment, CraftThermal, SensorSource, SensorSources } from '@klgs/mission/api';
import { EQUIPMENT } from '@klgs/mission/equipment';
import type { TelemetryNotice, TelemetrySet } from '@klgs/mission/telemetry';
import dictionary from '../protocol/dictionary.json';
import { APID, seqDelta } from './codec';
import type { CraftStatus, Packet } from './codec';

export type TelemetryKind = 'housekeeping' | 'sensors' | 'attitude' | 'gps' | 'craftStatus';

type EnumName = Exclude<keyof typeof dictionary.enums, 'scheduleEvent'>;
/** The dictionary's word for a code, or the code with a question mark. */
export const enumName = (group: EnumName, code: number): string => (dictionary.enums[group] as Record<string, string>)[String(code)] ?? `?${code}`;

const STREAM: Record<Packet['kind'], number> = {
  housekeeping: APID.HOUSEKEEPING, sensors: APID.SENSORS, attitude: APID.ATTITUDE, command: APID.COMMAND, imageChunk: APID.IMAGE_CHUNK,
  verification: APID.VERIFICATION, gps: APID.GPS, craftStatus: APID.CRAFT_STATUS,
};

export const KLSAT_TELEMETRY: TelemetrySet<Packet, TelemetryKind, 'housekeeping'> = {
  kinds: { housekeeping: 'frame', attitude: 'frame', gps: 'frame', sensors: 'detail', craftStatus: 'detail' },
  stateKind: 'housekeeping',
  stream: (p) => STREAM[p.kind],
  // a jump of about half the count or more is a count that went back, not that many lost packets
  lostBetween: (previous, current) => { const d = seqDelta(previous, current); return d > 1 && d < 8000 ? d - 1 : 0; },
  linkMode: (hk) => (hk.linkMode === 0 ? 'ENGINEERING' : 'MISSION'),
  contact: (hk) => ({ text: enumName('contact', hk.contact), yes: hk.contact === 1 }),
  // the battery's state of charge
  trend: (hk) => { const { physical, simulated, effective } = hk.channels[0]; return { physical, simulated, effective }; },
  notices: (p, before) => {
    const out: TelemetryNotice[] = [];
    if (p.kind === 'housekeeping') {
      const was = before?.kind === 'housekeeping' ? before : null;
      if (was && was.mode !== p.mode) out.push({ kind: 'mode_changed', detail: { mode: enumName('mode', p.mode) } });
      if (was && was.contact !== p.contact) out.push({ kind: 'contact_changed', detail: { contact: enumName('contact', p.contact) } });
      if (!was) out.push({ kind: 'first_frame', detail: { mode: enumName('mode', p.mode) } });
    }
    if (p.kind === 'craftStatus') {
      const lowBattery = (s: CraftStatus | null) => autonomyOf(s?.control)?.modeReason === 'LOW_BATTERY';
      if (lowBattery(p) && !lowBattery(before?.kind === 'craftStatus' ? before : null)) out.push({ kind: 'low_battery_safe' });
    }
    return out;
  },
};

/** The six source codes of a Sensors packet by name; null when the packet has none. */
export function sensorSources(codes: number[] | undefined): SensorSources | null {
  if (!codes) return null;
  const at = (i: number): SensorSource => (codes[i] === 1 ? 'physical' : codes[i] === 2 ? 'simulated' : 'none');
  return { light: at(0), pressure: at(1), proximity: at(2), accel: at(3), gyro: at(4), mag: at(5) };
}

/** The control and pointing blocks of a Craft status packet in words; null when the packet has no control block. */
export function autonomyOf(c: CraftStatus['control'], p?: CraftStatus['pointing']): Autonomy | null {
  if (!c) return null;
  return {
    control: (['OFF', 'DETUMBLE', 'SUN_POINTING', 'WAIT_FOR_SUN', 'NADIR_POINTING', 'DRIFT'] as const)[c.mode] ?? 'UNKNOWN',
    modeReason: (['START', 'COMMAND', 'LOW_BATTERY'] as const)[c.modeReason] ?? 'UNKNOWN', sunAngleDeg: c.sunAngleDeg,
    pointing: p ? (['OFF', 'SUN', 'NADIR'] as const)[p.target] ?? 'UNKNOWN' : null, nadirAngleDeg: p?.nadirAngleDeg ?? null,
  };
}

/** The temperature block of a Craft status packet; null when the packet has none. */
export function thermalOf(t: CraftStatus['thermal']): CraftThermal | null {
  return t ? { faces: t.tempC.slice(0, 6), inside: t.tempC[6], heaterOn: t.heaterOn } : null;
}

/** The equipment block of a Craft status packet in words; null when the packet has none. */
export function equipmentOf(e: CraftStatus['equipment']): CraftEquipment | null {
  if (!e) return null;
  const at = (i: number) => (e[i] === 255 ? null : EQUIPMENT[i].settings[e[i]] ?? 'UNKNOWN');
  return { heater: at(0), gyro: at(1), downlinkRate: at(2), cameraCover: at(3) } as CraftEquipment;
}
