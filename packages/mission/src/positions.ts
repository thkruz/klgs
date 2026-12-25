import type { ClientMessage, PositionId, PositionInfo, Role, BoardEntry, GoStatus } from './api';
import { EQUIPMENT, equipmentKey } from './equipment';
import type { EquipmentKey } from './equipment';

/**
 * Console positions. A position is chosen per console, apart from the role (operator or instructor). The role is the authorisation to
 * use instructor functions; the position says which commands this seat may send. This table is the only place that says so: the server
 * enforces it and sends it to every console in the state message, and the console only mirrors it.
 */

/** Command identity used by the authority table. SET_MODE is split by mode and SET_EQUIPMENT by item, because the positions treat them differently. */
export type AuthKey = 'PING' | 'CAPTURE' | 'LIST_IMAGES' | 'GET_IMAGE' | 'SET_GPS' | 'SET_POINTING' | 'NOMINAL' | 'SAFE' | 'POWER_SAVE' | EquipmentKey;

export const POSITION_IDS: PositionId[] = ['FLIGHT', 'EPS', 'COMMS', 'PAYLOAD', 'CYBER', 'ANALYSIS'];
export const POSITIONS: Record<PositionId | 'WALL', PositionInfo> = {
  FLIGHT: { id: 'FLIGHT', label: 'Flight director', team: 'MISSION_CONTROL', home: 'overview', allow: 'all', reports: false },
  EPS: { id: 'EPS', label: 'Power', team: 'MISSION_CONTROL', home: 'power', allow: ['NOMINAL', 'POWER_SAVE', 'HEATER'], reports: true },
  COMMS: { id: 'COMMS', label: 'Comms', team: 'GROUND_LINK', home: 'comms', allow: ['PING', 'DOWNLINK_RATE'], reports: true },
  PAYLOAD: { id: 'PAYLOAD', label: 'Payload', team: 'PAYLOAD', home: 'payload', allow: ['CAPTURE', 'LIST_IMAGES', 'GET_IMAGE', 'CAMERA_COVER'], reports: true },
  CYBER: { id: 'CYBER', label: 'Cybersecurity', team: 'CYBERSECURITY', home: 'security', allow: [], reports: true },
  ANALYSIS: { id: 'ANALYSIS', label: 'Analysis', team: 'ANALYSIS', home: 'analysis', allow: [], reports: false },
  WALL: { id: 'WALL', label: 'Wall display', team: null, home: 'overview', allow: [], reports: false },
};
/** Positions that report GO / NO-GO to FLIGHT. */
export const BOARD_POSITIONS: PositionId[] = POSITION_IDS.filter((p) => POSITIONS[p].reports);

/** The position a console asked for: FLIGHT when it named none, null when there is no such position. */
export function parsePosition(v: unknown): PositionId | 'WALL' | null {
  if (v === null || v === undefined) return 'FLIGHT';
  const s = String(v).toUpperCase();
  return s === 'WALL' || (POSITION_IDS as string[]).includes(s) ? (s as PositionId | 'WALL') : null;
}

/** This console only watches the live operation: its position has no command, and it does not hold the instructor role. */
export function onlyObserves(role: Role, position: PositionId | 'WALL'): boolean {
  return position === 'WALL' || (role !== 'instructor' && POSITIONS[position].allow.length === 0);
}

/** Who may stop commands with a hold, and allow them again. */
export const mayHoldCommands = (role: Role, position: PositionId | 'WALL') => position !== 'WALL' && (role === 'instructor' || position === 'CYBER');
/** Who may open a security incident, link events to it and close it. */
export const mayManageIncidents = (role: Role, position: PositionId | 'WALL') => position !== 'WALL' && (role === 'instructor' || position === 'CYBER');
/** Who may add a note to a security incident, and say who handles it. */
export const mayNoteIncidents = (role: Role, position: PositionId | 'WALL') => position !== 'WALL' && (role === 'instructor' || position === 'CYBER' || position === 'FLIGHT');
/** Who may write a finding of the analysis, and withdraw it. */
export const mayWriteFindings = (role: Role, position: PositionId | 'WALL') => position !== 'WALL' && (role === 'instructor' || position === 'ANALYSIS');
/** Who confirms that a finding was read. */
export const mayAcknowledgeFindings = (role: Role, position: PositionId | 'WALL') => position !== 'WALL' && (role === 'instructor' || position === 'FLIGHT');
/** Who may switch the ground station's transmit chain and move its dish. */
export const mayOperateStation = (role: Role, position: PositionId | 'WALL') => position !== 'WALL' && (role === 'instructor' || position === 'FLIGHT' || position === 'COMMS');
/** Who may send a single command through a hold. */
export const mayOverrideHold = (role: Role, position: PositionId | 'WALL') => position !== 'WALL' && (role === 'instructor' || position === 'FLIGHT');

/** Who may approve the command plan of a pass, and take it out of force. */
export const mayApprovePlans = (role: Role, position: PositionId | 'WALL') => position !== 'WALL' && (role === 'instructor' || position === 'FLIGHT');

/** The authority key of a command message, or null for a message that is not a command. */
export function authKey(m: ClientMessage): AuthKey | null {
  if (m.type !== 'command') return null;
  if (m.name === 'SET_MODE') return m.mode === 0 ? 'SAFE' : m.mode === 2 ? 'POWER_SAVE' : 'NOMINAL';
  // An item that does not exist is refused for its arguments; until then it counts as one only FLIGHT may send.
  if (m.name === 'SET_EQUIPMENT') return equipmentKey(m.item) ?? 'GYRO';
  return m.name;
}

/** The authority key of a stored command record (name and arguments), for resend. */
export function authKeyOfRecord(name: string, args: Record<string, number>): AuthKey | null {
  if (name === 'SET_MODE') return args.mode === 0 ? 'SAFE' : args.mode === 2 ? 'POWER_SAVE' : 'NOMINAL';
  if (name === 'SET_EQUIPMENT') return equipmentKey(args.item) ?? 'GYRO';
  return (['PING', 'CAPTURE', 'LIST_IMAGES', 'GET_IMAGE', 'SET_GPS', 'SET_POINTING'] as string[]).includes(name) ? (name as AuthKey) : null;
}

/** Why this console may not send the command, or null when it may. The instructor role keeps full authority at every position. */
export function authorityRefusal(role: Role, position: PositionId | 'WALL', key: AuthKey, table: Record<string, PositionInfo> = POSITIONS): string | null {
  if (role === 'instructor' && position !== 'WALL') return null;
  // SET_GPS can expose the phone owner's real location: protocol/PROTOCOL.md makes it an instructor command, whatever the position.
  if (key === 'SET_GPS') return position === 'WALL' ? 'the wall display is read-only' : 'SET_GPS is an instructor command (any position, instructor role)';
  const p = table[position];
  if (p.allow === 'all' || p.allow.includes(key)) return null;
  if (position === 'WALL') return 'the wall display is read-only';
  const label = key === 'NOMINAL' ? 'SET_MODE NOMINAL' : key === 'SAFE' ? 'SET_MODE SAFE' : key === 'POWER_SAVE' ? 'SET_MODE POWER_SAVE' : EQUIPMENT.some((e) => e.key === key) ? `SET_EQUIPMENT ${key}` : key;
  return key === 'SAFE' ? 'only the FLIGHT position may command SAFE' : `${label} is outside the ${position} position's authority`;
}

/** GO / NO-GO board of one target. */
export class GoBoard {
  private s = new Map<PositionId, { status: GoStatus; atMs: number | null }>();
  constructor() { for (const p of BOARD_POSITIONS) this.s.set(p, { status: 'none', atMs: null }); }
  /** Returns false for a position that does not report. */
  set(position: PositionId | 'WALL', status: GoStatus, now: number): boolean {
    if (!BOARD_POSITIONS.includes(position as PositionId)) return false;
    this.s.set(position as PositionId, { status, atMs: now });
    return true;
  }
  /** Reset every position to no report. */
  poll(now: number) { for (const p of BOARD_POSITIONS) this.s.set(p, { status: 'none', atMs: now }); }
  view(connected: (p: PositionId) => boolean): BoardEntry[] {
    return BOARD_POSITIONS.map((p) => ({ position: p, status: this.s.get(p)!.status, atMs: this.s.get(p)!.atMs, connected: connected(p) }));
  }
}
