/** The KLSAT command set: how a console message becomes a command packet, and what a verification packet says in words. */
import type { ClientMessage } from '@klgs/mission/api';
import type { CommandRequest, CommandSet, VerificationReport } from '@klgs/mission/commanding';
import { equipmentSettings } from '@klgs/mission/equipment';
import { authKey, authKeyOfRecord, authorityRefusal } from '@klgs/mission/positions';
import dictionary from '../protocol/dictionary.json';
import { OPCODE, OPCODE_NAMES, encode } from './codec';
import type { Command, Verification, VerificationPayload } from './codec';

/** These act on the simulator, or can expose where the phone is. */
export const INSTRUCTOR_OPS: ReadonlySet<number> = new Set([OPCODE.SET_OVERRIDE, OPCODE.CLEAR_OVERRIDE, OPCODE.SET_GPS, OPCODE.SET_FAULT]);

type Fields = Omit<Command, 'kind' | 'seq' | 'utcMs' | 'commandId' | 'opcode'>;
type ConsoleCommand = Extract<ClientMessage, { type: 'command' }>;

const isChannel = (n: number) => Number.isInteger(n) && n >= 0 && n < dictionary.channels.length;

/** SAFE, POWER_SAVE and switching the GPS receiver off. */
const hazardous = (m: ConsoleCommand) => (m.name === 'SET_MODE' && (m.mode === 0 || m.mode === 2)) || (m.name === 'SET_GPS' && m.gpsReceiver === false);

/** Arguments of a console command, for the packet and for the log. */
function consoleArguments(m: ConsoleCommand): { bad: boolean; args: Record<string, number>; fields: Fields } {
  switch (m.name) {
    case 'SET_MODE': {
      const iv = m.engineeringIntervalS;
      const bad = (m.mode !== 0 && m.mode !== 1 && m.mode !== 2) || (iv !== undefined && (m.mode !== 2 || !Number.isInteger(iv) || iv < 0 || iv > 65535));
      const interval = iv === undefined ? null : { engineeringIntervalS: iv };
      return { bad, args: { mode: m.mode ?? -1, ...interval }, fields: { mode: m.mode, ...interval } };
    }
    case 'SET_GPS': return {
      bad: typeof m.gpsReceiver !== 'boolean' || typeof m.gpsReal !== 'boolean',
      args: { gpsReceiver: m.gpsReceiver ? 1 : 0, gpsReal: m.gpsReal ? 1 : 0 }, fields: { gpsReceiver: !!m.gpsReceiver, gpsReal: !!m.gpsReal },
    };
    case 'SET_POINTING': return { bad: m.pointing !== 0 && m.pointing !== 1 && m.pointing !== 2, args: { pointing: m.pointing ?? -1 }, fields: { pointing: m.pointing } };
    case 'SET_EQUIPMENT': {
      const { item, setting } = m;
      const bad = !Number.isInteger(setting) || equipmentSettings(item)?.[setting!] === undefined;
      return { bad, args: { item: item ?? -1, setting: setting ?? -1 }, fields: { item, setting } };
    }
    case 'GET_IMAGE': { const imageId = m.imageId ?? -1; return { bad: !Number.isInteger(imageId) || imageId < 1 || imageId > 65535, args: { imageId }, fields: { imageId } }; }
    default: return { bad: false, args: {}, fields: {} };
  }
}

function read(m: ClientMessage): CommandRequest<Command> | null {
  const request = (opcode: number, bad: boolean, args: Record<string, number>, fields: Fields): CommandRequest<Command> => ({
    opcode, name: OPCODE_NAMES[opcode], args, badArguments: bad, unconfirmed: m.type === 'command' && hazardous(m) && m.confirmed !== true,
    authority: (role, position) => { const key = authKey(m); return key ? authorityRefusal(role, position, key) : null; },
    packet: (header) => ({ kind: 'command', ...header, opcode, ...fields }),
  });
  switch (m.type) {
    case 'command': {
      const opcode: number | undefined = OPCODE[m.name];
      if (opcode === undefined) return null;
      const { bad, args, fields } = consoleArguments(m);
      return request(opcode, bad, args, fields);
    }
    case 'override': {
      const { channel, value, durationS } = m;
      const bad = !isChannel(channel) || !Number.isFinite(value) || !Number.isInteger(durationS) || durationS < 1 || durationS > 600;
      return request(OPCODE.SET_OVERRIDE, bad, { channel, value, durationS }, { channel, value, durationS });
    }
    case 'clear_override': return request(OPCODE.CLEAR_OVERRIDE, !isChannel(m.channel), { channel: m.channel }, { channel: m.channel });
    case 'fault': {
      const { fault, active } = m;
      return request(OPCODE.SET_FAULT, !(String(fault) in dictionary.enums.fault) || typeof active !== 'boolean', { fault, active: active ? 1 : 0 }, { fault, active });
    }
    default: return null;
  }
}

export const KLSAT_COMMANDS: CommandSet<Command> = {
  neverHeld: (opcode, args) => opcode === OPCODE.SET_MODE && args.mode === 0,
  read, encode, instructorOps: INSTRUCTOR_OPS, sequenceCounts: 0x4000,
  resendAuthority: (rec, role, position) => { const key = authKeyOfRecord(rec.name, rec.args); return key ? authorityRefusal(role, position, key) : null; },
};

const text = (table: Record<string, string>, v: number) => table[String(v)] ?? `?${v}`;

function payloadText(p: VerificationPayload): string | null {
  switch (p.type) {
    case 'capture': return `image ${p.imageId}`;
    case 'getImage': return `image ${p.imageId}, ${p.chunkCount} chunks`;
    case 'getImageFile': return `image ${p.imageId}, file transfer ${p.transaction}`;
    case 'list': return p.images.length ? p.images.map((e) => `#${e.imageId} (${e.length} B, CRC-32 ${e.crc32.toString(16).padStart(8, '0')}, captured ${new Date(e.capturedUtcMs).toISOString().slice(11, 19)}Z)`).join('; ') : 'no images';
    default: return null;
  }
}

export function verificationReport(v: Verification): VerificationReport {
  const reason = v.reason ? text(dictionary.enums.reason, v.reason) : null;
  return { commandId: v.commandId, stage: text(dictionary.enums.stage, v.stage).toLowerCase(), reason, duplicate: reason === 'DUPLICATE', payloadText: payloadText(v.payload) };
}
