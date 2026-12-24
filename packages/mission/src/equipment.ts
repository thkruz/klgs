/** The equipment a crew can switch with SET_EQUIPMENT. The console, the authority table and the command log all read this list. */
export const EQUIPMENT = [
  { item: 1, key: 'HEATER', label: 'Battery heater', settings: ['AUTO', 'ON', 'OFF'] },
  { item: 2, key: 'GYRO', label: 'Gyro in use', settings: ['MAIN', 'SPARE'] },
  { item: 3, key: 'DOWNLINK_RATE', label: 'Downlink rate', settings: ['HIGH', 'LOW', 'RELAY'] },
  { item: 4, key: 'CAMERA_COVER', label: 'Camera cover', settings: ['OPEN', 'CLOSED'] },
] as const;
export type EquipmentKey = (typeof EQUIPMENT)[number]['key'];

/** The authority key of an item number, or null for an item that does not exist. */
export const equipmentKey = (item: number | undefined): EquipmentKey | null => EQUIPMENT.find((e) => e.item === item)?.key ?? null;
/** The settings of an item in words; the place in the list is the number on the wire. */
export const equipmentSettings = (item: number | undefined): readonly string[] | null => EQUIPMENT.find((e) => e.item === item)?.settings ?? null;
