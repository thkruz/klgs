/**
 * Helper API for writing procedures, validation, and condition evaluation. A procedure is plain data: the runner walks the
 * steps, so it can highlight, pause and report each one.
 */
import { equipmentSettings } from '../equipment';
import { POSITION_IDS } from '../positions';
import type { ArgValue, CompareOp, Condition, OnFail, Procedure, Report, Step, StepCommand } from './types';

type Opts = { label?: string; onFail?: OnFail };

/** Fixed telemetry fields besides the Systems mnemonics. The mission's enum table says which values an enum field can have. */
export const ENUM_FIELDS = ['mode', 'linkMode', 'contact', 'sun', 'captureState'] as const;
/** Enum name, then number as text, then the name of the value. The `enums` block of a mission's dictionary has this form. */
export type EnumTable = Record<(typeof ENUM_FIELDS)[number], Record<string, string>>;
/**
 * Fields that the ground itself works out, with every value they can have. Besides these:
 * signalLocked: the receiver decodes the downlink (also true on a cable link, where nothing is modeled).
 * commandLinkReady: the space link would take a sequence-controlled command now (true without transfer frames while the craft is connected).
 * commandHold: CYBER or the instructor stopped commands.
 * scheduleKnown: the craft has a schedule, so its mission clock is known.
 * queuedCommands: commands that wait in the queue for contact.
 * transferRunning: a picture was asked for and is on its way down. incompletePictures: pictures that were asked for and did not arrive whole, no value
 * while the ground knows nothing about pictures; incompleteImageId: the newest of them.
 * The security of the space link has no value on a link without transfer frames, while the craft is not connected and while telemetry is stale:
 * securityProblem: the ground can not use its keys and numbers, or they do not fit those of the craft.
 * securityAssociationOk: commands, SAFE and telemetry each use an association that works on both sides.
 * securityAlarm: the craft rejected a frame since the last alarm reset. securityBadMac, securityBadSequence: about the last frame only. These three
 * come from the craft's security report, and have no value without a recent one.
 * unknownSenders: how many rows of the security log say that the craft accepted a command frame of somebody else, without those in a closed incident.
 * No value without a recent report. The ground does not see each such frame: linkSecurity.ts says which ones it misses.
 */
export const GROUND_ENUMS: Record<string, string[]> = {
  heater: ['AUTO', 'ON', 'OFF', 'UNKNOWN'],
  cameraCover: ['OPEN', 'CLOSED', 'UNKNOWN'],
  attitudeControl: ['OFF', 'DETUMBLE', 'SUN_POINTING', 'WAIT_FOR_SUN', 'NADIR_POINTING', 'DRIFT', 'UNKNOWN'],
};
/** Fields that only a position that sees the security log may read in a procedure. Runs and reports with them go to the same positions only. */
export const SECURITY_FIELDS = ['securityProblem', 'securityAlarm', 'securityBadMac', 'securityBadSequence', 'securityAssociationOk', 'unknownSenders'];
/** A procedure that reads the security of the link. */
export const readsSecurity = (p: Procedure): boolean => p.steps.some((s) => (s.kind === 'check' || s.kind === 'waitFor') && SECURITY_FIELDS.includes(s.when.ref));
/** The same for a stored report: its procedure may have changed since, or be gone. */
export const reportsSecurity = (r: Pick<Report, 'steps'>): boolean => r.steps.some((s) => SECURITY_FIELDS.includes(s.condition?.split(' ')[0] ?? ''));
function fieldValues(enums: EnumTable, field: string): string[] | null {
  if (Object.hasOwn(GROUND_ENUMS, field)) return GROUND_ENUMS[field];
  const f = ENUM_FIELDS.find((x) => x === field);
  if (!f) return null;
  // the ground itself reports NO SIGNAL when no frame arrives
  return f === 'contact' ? [...Object.values(enums.contact), 'NO SIGNAL'] : Object.values(enums[f]);
}
export const BOOL_FIELDS = ['connected', 'stale', 'canCommand', 'signalLocked', 'commandLinkReady', 'commandHold', 'scheduleKnown', 'transferRunning', ...SECURITY_FIELDS.filter((f) => f !== 'unknownSenders')];
export const NUM_FIELDS = ['imageCount', 'lastImageId', 'recorderDepth', 'queuedCommands', 'incompletePictures', 'incompleteImageId', 'unknownSenders'];
export const FIELD_NAMES = [...ENUM_FIELDS, ...Object.keys(GROUND_ENUMS), ...BOOL_FIELDS, ...NUM_FIELDS];

export const COMMAND_NAMES = ['PING', 'CAPTURE', 'LIST_IMAGES', 'SET_MODE', 'GET_IMAGE', 'SET_GPS', 'SET_POINTING', 'SET_EQUIPMENT'];

/** Builders. Each returns a step as data. */
export const step = {
  say: (text: string, o: Opts = {}): Step => ({ kind: 'say', text, ...o }),
  command: (command: StepCommand, o: Opts & { timeoutS?: number } = {}): Step => ({ kind: 'command', command, ...o }),
  waitFor: (ref: string, op: CompareOp, value: Condition['value'], timeoutS = 30, o: Opts = {}): Step => ({ kind: 'waitFor', when: { ref, op, value }, timeoutS, ...o }),
  check: (ref: string, op: CompareOp, value: Condition['value'], o: Opts = {}): Step => ({ kind: 'check', when: { ref, op, value }, ...o }),
  checkLimits: (mnemonics: string[], o: Opts = {}): Step => ({ kind: 'checkLimits', mnemonics, ...o }),
  confirm: (question?: string, o: Opts = {}): Step => ({ kind: 'confirm', ...(question ? { question } : {}), ...o }),
  wait: (seconds: number, o: Opts = {}): Step => ({ kind: 'wait', seconds, ...o }),
};

export function defineProcedure(p: Procedure): Procedure { return p; }

export function conditionText(c: Condition): string {
  return c.op === 'between' && Array.isArray(c.value) ? `${c.ref} between ${c.value[0]} and ${c.value[1]}` : `${c.ref} ${c.op} ${String(c.value)}`;
}

/** Default label of a step. */
export function stepLabel(s: Step): string {
  if (s.label) return s.label;
  switch (s.kind) {
    case 'say': return s.text;
    case 'command': { const c = s.command; const a = Object.entries(c).filter(([k]) => k !== 'name').map(([k, v]) => `${k}=${typeof v === 'object' ? (v as { fromTelemetry: string }).fromTelemetry : String(v)}`).join(' '); return `Send ${c.name}${a ? ' ' + a : ''}`; }
    case 'waitFor': return `Wait for ${conditionText(s.when)}`;
    case 'check': return `Check ${conditionText(s.when)}`;
    case 'checkLimits': return `Check limits: ${s.mnemonics.join(', ')}`;
    case 'confirm': return s.question ?? 'Operator confirmation';
    case 'wait': return `Wait ${s.seconds} s`;
  }
}

export interface ValidateContext {
  /** Systems mnemonics that have a numeric value. */
  mnemonics: Set<string>;
  /** Fields the runner can read besides mnemonics (default FIELD_NAMES). */
  fields?: string[];
  /** Values of the enum fields, from the mission's dictionary. Without it a value that a field never has is not found. */
  enums?: EnumTable;
}

function validateCondition(where: string, c: any, ctx: ValidateContext, errors: string[]) {
  if (!c || typeof c !== 'object') { errors.push(`${where}: condition missing`); return; }
  const fields = ctx.fields ?? FIELD_NAMES;
  const known = fields.includes(c.ref) || ctx.mnemonics.has(c.ref);
  if (typeof c.ref !== 'string' || !known) { errors.push(`${where}: unknown telemetry reference "${c.ref}" (fields: ${fields.join(', ')}; or a Systems mnemonic such as BATT_SOC)`); return; }
  if (!['==', '!=', '<', '>', '<=', '>=', 'between'].includes(c.op)) { errors.push(`${where}: unknown operator "${c.op}"`); return; }
  const numeric = ctx.mnemonics.has(c.ref) || NUM_FIELDS.includes(c.ref);
  if (c.op === 'between') {
    if (!numeric) errors.push(`${where}: "between" needs a numeric reference, ${c.ref} is not numeric`);
    if (!Array.isArray(c.value) || c.value.length !== 2 || !c.value.every((x: unknown) => typeof x === 'number' && Number.isFinite(x)) || c.value[0] > c.value[1]) errors.push(`${where}: between needs [low, high] numbers with low <= high`);
    return;
  }
  if (['<', '>', '<=', '>='].includes(c.op) && (!numeric || typeof c.value !== 'number')) { errors.push(`${where}: operator ${c.op} needs a numeric reference and a number (${c.ref} ${c.op} ${String(c.value)})`); return; }
  if (numeric && typeof c.value !== 'number') errors.push(`${where}: ${c.ref} is numeric, value ${JSON.stringify(c.value)} is not a number`);
  if (BOOL_FIELDS.includes(c.ref) && typeof c.value !== 'boolean') errors.push(`${where}: ${c.ref} is true/false, value ${JSON.stringify(c.value)} is not`);
  const allowed = ctx.enums ? fieldValues(ctx.enums, c.ref) : null;
  if (allowed && !allowed.includes(c.value as string)) errors.push(`${where}: ${c.ref} is never ${JSON.stringify(c.value)} (allowed: ${allowed.join(', ')})`);
}

function validateArg(where: string, name: string, v: ArgValue | undefined, ctx: ValidateContext, errors: string[]) {
  if (v === undefined) return;
  if (typeof v === 'object') {
    const f = (ctx.fields ?? FIELD_NAMES);
    if (!f.includes(v.fromTelemetry) || !NUM_FIELDS.includes(v.fromTelemetry)) errors.push(`${where}: ${name} reads telemetry field "${v.fromTelemetry}", which is not a numeric field (${NUM_FIELDS.join(', ')})`);
  }
}

/** Validates a catalogue. Returns every problem found, each naming procedure and step. */
export function validateProcedures(list: Procedure[], ctx: ValidateContext, positions: string[] = [...POSITION_IDS, 'WALL']): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  for (const p of list) {
    const w = `procedure ${p?.id ?? '(no id)'}`;
    if (!p || typeof p.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(p.id)) { errors.push(`${w}: id must be lower case letters, digits and dashes`); continue; }
    if (ids.has(p.id)) errors.push(`${w}: duplicate id`);
    ids.add(p.id);
    if (!p.title) errors.push(`${w}: title missing`);
    if (!p.purpose) errors.push(`${w}: purpose missing`);
    if (!positions.includes(p.position)) errors.push(`${w}: unknown position "${p.position}"`);
    if (!Array.isArray(p.steps) || p.steps.length === 0) { errors.push(`${w}: no steps`); continue; }
    p.steps.forEach((s, i) => {
      const sw = `${w} step ${i + 1}`;
      if (s.onFail !== undefined && !['stop', 'ask', 'continue'].includes(s.onFail)) errors.push(`${sw}: onFail must be stop, ask or continue`);
      switch (s.kind) {
        case 'say': if (!s.text) errors.push(`${sw}: say needs text`); break;
        case 'command': {
          const c = s.command;
          if (!c || !COMMAND_NAMES.includes(c.name)) { errors.push(`${sw}: unknown command "${c?.name}" (known: ${COMMAND_NAMES.join(', ')})`); break; }
          if (c.name === 'SET_MODE') {
            if (![0, 1, 2].includes(c.mode as number)) errors.push(`${sw}: SET_MODE needs mode 0, 1 or 2`);
            if (c.engineeringIntervalS !== undefined && c.mode !== 2) errors.push(`${sw}: engineeringIntervalS is only for mode 2`);
          }
          if (c.name === 'GET_IMAGE' && c.imageId === undefined) errors.push(`${sw}: GET_IMAGE needs imageId`);
          if (c.name === 'GET_IMAGE') validateArg(sw, 'imageId', c.imageId, ctx, errors);
          if (c.name === 'SET_GPS' && (typeof c.gpsReceiver !== 'boolean' || typeof c.gpsReal !== 'boolean')) errors.push(`${sw}: SET_GPS needs gpsReceiver and gpsReal`);
          if (c.name === 'SET_POINTING' && ![0, 1, 2].includes(c.pointing as number)) errors.push(`${sw}: SET_POINTING needs pointing 0, 1 or 2`);
          if (c.name === 'SET_EQUIPMENT' && equipmentSettings(c.item)?.[c.setting ?? -1] === undefined) errors.push(`${sw}: SET_EQUIPMENT needs an item and one of its settings`);
          if (s.timeoutS !== undefined && !(s.timeoutS > 0)) errors.push(`${sw}: timeoutS must be above 0`);
          break;
        }
        case 'waitFor': validateCondition(sw, s.when, ctx, errors); if (s.timeoutS !== undefined && !(s.timeoutS > 0)) errors.push(`${sw}: timeoutS must be above 0`); break;
        case 'check': validateCondition(sw, s.when, ctx, errors); break;
        case 'checkLimits':
          if (!Array.isArray(s.mnemonics) || s.mnemonics.length === 0) errors.push(`${sw}: checkLimits needs mnemonics`);
          else for (const m of s.mnemonics) if (!ctx.mnemonics.has(m)) errors.push(`${sw}: unknown Systems mnemonic "${m}"`);
          break;
        case 'confirm': break;
        case 'wait': if (!(s.seconds > 0) || s.seconds > 3600) errors.push(`${sw}: wait needs seconds between 0 and 3600`); break;
        default: errors.push(`${sw}: unknown step kind "${(s as { kind: string }).kind}"`);
      }
    });
  }
  return errors;
}

export type Reading = string | number | boolean | null | undefined;

/** Evaluates a condition against a value. A missing value never satisfies a condition. */
export function evalCondition(c: Condition, v: Reading): boolean {
  if (v === null || v === undefined) return false;
  switch (c.op) {
    case '==': return v === c.value;
    case '!=': return v !== c.value;
    case 'between': return typeof v === 'number' && Array.isArray(c.value) && v >= c.value[0] && v <= c.value[1];
    default: {
      if (typeof v !== 'number' || typeof c.value !== 'number') return false;
      return c.op === '<' ? v < c.value : c.op === '>' ? v > c.value : c.op === '<=' ? v <= c.value : v >= c.value;
    }
  }
}

export function showReading(v: Reading): string {
  if (v === null || v === undefined) return 'no value';
  return typeof v === 'number' ? String(Math.round(v * 1000) / 1000) : String(v);
}

/** Hazardous command: the word the operator must type, as in the console command panel. */
export function hazardOf(c: StepCommand): { word: string; text: string } | null {
  if (c.name === 'SET_MODE' && c.mode === 0) return { word: 'SAFE', text: 'SAFE skips scheduled captures until NOMINAL is commanded again.' };
  if (c.name === 'SET_MODE' && c.mode === 2) return { word: 'SLEEP', text: 'POWER_SAVE stops live telemetry between contacts: the craft is silent out of contact until the next pass.' };
  if (c.name === 'SET_GPS' && c.gpsReceiver === false) return { word: 'GPS OFF', text: 'Switching the GPS receiver off stops GPS packets until it is switched on again.' };
  return null;
}
