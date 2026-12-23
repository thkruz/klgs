/**
 * Writes the telemetry and command dictionary as XTCE 1.2 XML (CCSDS 660.0-B-2). The dictionary stays the one source: `npm run xtce`
 * writes xtce/klsat.xtce.xml from it, and a test fails when that file is old. What the file does and does not say is in
 * xtce/CONFORMANCE.md.
 */
import dictionary from '../protocol/dictionary.json';
import { expandLayout, MAX_CHANNELS, TM_APIDS, TM_DATA_START, TYPE_SIZE, apidName, apidRateHz, layoutDescription } from './layout';
import type { LayoutItem } from './layout';

export const XTCE_NAMESPACE = 'http://www.omg.org/spec/XTCE/20180204';

interface CommandArg { id: string; off: number; type: 'u8' | 'u16' | 'f32'; optional?: boolean; unit?: string; min?: number; max?: number; values?: Record<string, string>; desc: string }
interface CommandEntry { opcode: number; name: string; channel: string; hazard?: string; description: string; rules: string; args: CommandArg[] }
const dict = dictionary as unknown as {
  protocol: number;
  channels: { id: string; yellowLow: number | null; redLow: number | null; yellowHigh: number | null; redHigh: number | null }[];
  enums: Record<string, Record<string, string>>;
  commands: CommandEntry[];
};

/** Bytes of the telemetry secondary header: u64 time and u8 flags. */
const TM_SEC = TM_DATA_START - 6;
/** The packet data length field of a telemetry packet with this many bytes of application data. */
const lengthField = (appBytes: number) => TM_SEC + appBytes - 1;

const PREFIX: Record<number, string> = { 1: 'HK', 2: 'SENS', 3: 'ATT', 8: 'IMG', 9: 'VER', 10: 'GPS', 11: 'CRAFT' };
/** The dictionary's enum for a command argument; the other arguments with values list them themselves. */
const ARG_ENUM: Record<string, string> = { mode: 'mode', fault: 'fault', target: 'pointing', item: 'equipment' };
/** GET_IMAGE takes up to this many chunk ranges (PROTOCOL.md). */
const MAX_RANGES = 32;

// --- XML -------------------------------------------------------------------------------------------------------------------------------

interface Node { tag: string; attrs: Record<string, string | number | boolean | undefined>; kids: (Node | string)[] }
type Kid = Node | string | undefined | false;
const el = (tag: string, attrs: Node['attrs'] = {}, ...kids: Kid[]): Node => ({ tag, attrs, kids: kids.filter((k): k is Node | string => k !== undefined && k !== false) });
/** An element that is left out when it has no children. */
const group = (tag: string, kids: Kid[], attrs: Node['attrs'] = {}) => (kids.some(Boolean) ? el(tag, attrs, ...kids) : undefined);
const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function render(n: Node, indent: string): string {
  const attrs = Object.entries(n.attrs).filter(([, v]) => v !== undefined).map(([k, v]) => ` ${k}="${escape(String(v))}"`).join('');
  const open = `${indent}<${n.tag}${attrs}`;
  if (!n.kids.length) return `${open}/>`;
  if (n.kids.every((k) => typeof k === 'string')) return `${open}>${escape(n.kids.join(''))}</${n.tag}>`;
  return `${open}>\n${n.kids.map((k) => render(k as Node, `${indent}  `)).join('\n')}\n${indent}</${n.tag}>`;
}

// --- types -----------------------------------------------------------------------------------------------------------------------------

/** XTCE names may not hold spaces, dots, slashes, colons or brackets. */
const safe = (s: string) => s.replace(/%/g, 'percent').replace(/\u00b0/g, 'deg').replace(/[^A-Za-z0-9_-]/g, '_');

/** A set of named types: the same name is written once. */
class Types {
  private nodes = new Map<string, Node>();
  add(name: string, make: () => Node): string {
    if (!this.nodes.has(name)) this.nodes.set(name, make());
    return name;
  }
  all() { return [...this.nodes.values()]; }
}

const unitSet = (unit?: string) => (unit ? el('UnitSet', {}, el('Unit', {}, unit)) : undefined);
const intEncoding = (bits: number) => el('IntegerDataEncoding', { encoding: 'unsigned', sizeInBits: bits });
const floatEncoding = () => el('FloatDataEncoding', { encoding: 'IEEE754_1985', sizeInBits: 32 });
const enumList = (values: Record<string, string>) =>
  el('EnumerationList', {}, ...Object.entries(values).map(([value, label]) => el('Enumeration', { value, label })));

/** A u64 of Unix epoch milliseconds. Raw times scale gives the seconds of the time type. */
const timeContent = () => [
  el('Encoding', { units: 'seconds', scale: '0.001' }, intEncoding(64)),
  el('ReferenceTime', {}, el('Epoch', {}, 'UNIX')),
];
const timeType = (types: Types) => types.add('unix_ms', () => el('AbsoluteTimeParameterType', { name: 'unix_ms' }, ...timeContent()));

/** Yellow limits become the warning range and red limits the critical range. A value outside a range is in alarm. */
function alarm(id: string): Node | undefined {
  const c = dict.channels.find((x) => x.id === id);
  if (!c) return undefined;
  const range = (tag: string, low: number | null, high: number | null) =>
    (low === null && high === null ? undefined : el(tag, { minInclusive: low ?? undefined, maxInclusive: high ?? undefined }));
  return group('DefaultAlarm', [group('StaticAlarmRanges', [range('WarningRange', c.yellowLow, c.yellowHigh), range('CriticalRange', c.redLow, c.redHigh)])]);
}

const intType = (types: Types, bits: number, unit?: string) => types.add(safe(`u${bits}${unit ? `_${unit}` : ''}`), () =>
  el('IntegerParameterType', { name: safe(`u${bits}${unit ? `_${unit}` : ''}`), signed: false, sizeInBits: bits }, unitSet(unit), intEncoding(bits)));

const enumType = (types: Types, name: string, bits = 8) => types.add(`enum_${name}`, () =>
  el('EnumeratedParameterType', { name: `enum_${name}` }, intEncoding(bits), enumList(dict.enums[name])));

const boolType = (types: Types, bits: number) => types.add(`bool_${bits}`, () =>
  el('BooleanParameterType', { name: `bool_${bits}` }, intEncoding(bits)));

function itemType(types: Types, item: LayoutItem): string {
  // the two parts of a layout with no numeric type of their own: a flag of one bit, and the heater switch in a byte
  if (item.bit !== undefined) return boolType(types, 1);
  if (item.path === 'thermal.heaterOn') return boolType(types, 8);
  if (item.enum) return enumType(types, item.enum);
  if (item.type === 'bytes') {
    // the rest of the packet: the data field holds length + 1 bytes, of which the header and the fields before take off + TM_SEC
    const before = TM_SEC + item.off - 1;
    return types.add('rest_of_packet', () => el('BinaryParameterType', { name: 'rest_of_packet' },
      el('BinaryDataEncoding', {}, el('SizeInBits', {}, el('DynamicValue', {},
        el('ParameterInstanceRef', { parameterRef: 'CCSDS_PKT_LEN' }),
        el('LinearAdjustment', { slope: 8, intercept: -8 * before }))))));
  }
  if (item.type === 'f32') {
    const limits = item.lim ? alarm(item.lim) : undefined;
    const name = safe(limits ? `f32_${item.lim}_limits` : `f32${item.unit ? `_${item.unit}` : ''}`);
    return types.add(name, () => el('FloatParameterType', { name, sizeInBits: 32 }, unitSet(item.unit), floatEncoding(), limits));
  }
  return intType(types, TYPE_SIZE[item.type] * 8, item.unit);
}

// --- telemetry -------------------------------------------------------------------------------------------------------------------------

function parameter(name: string, type: string, description: string, alias?: string): Node {
  return el('Parameter', { name, parameterTypeRef: type, shortDescription: description },
    alias === undefined ? undefined : el('AliasSet', {}, el('Alias', { nameSpace: 'dictionary', alias })));
}

/** Upper-case ids are mnemonics and unique as they are; the others get the packet's prefix. */
const parameterName = (apid: number, id: string) => safe(/^[A-Z]{2,}_/.test(id) ? id : `${PREFIX[apid]}_${id}`);

const comparison = (parameterRef: string, value: number, comparisonOperator = '==') => el('Comparison', { parameterRef, value, comparisonOperator });
const condition = (operator: string, value: number) => el('Condition', {},
  el('ParameterInstanceRef', { parameterRef: 'CCSDS_PKT_LEN' }), el('ComparisonOperator', {}, operator), el('Value', {}, String(value)));

/** When an item is in the packet: all of them are told apart by the packet data length. Undefined: always. */
function includeCondition(apid: number, item: LayoutItem, items: LayoutItem[]): Node | undefined {
  const end = (i: LayoutItem) => i.off + TYPE_SIZE[i.type];
  const atLeast = (bytes: number) => el('IncludeCondition', {}, comparison('CCSDS_PKT_LEN', lengthField(bytes), '>='));
  if (item.optional) return atLeast(Math.max(...items.filter((i) => i.optional === item.optional).map(end)));
  if (item.when) {
    // verification payloads: after commandId, stage and reason come 2 bytes (capture), 4 (get image) or a list of 1 + 18 n
    const head = 6;
    if (item.when.eq === 'capture') return el('IncludeCondition', {}, comparison('CCSDS_PKT_LEN', lengthField(head + 2)));
    if (item.when.eq === 'getImage') return el('IncludeCondition', {}, comparison('CCSDS_PKT_LEN', lengthField(head + 4)));
    if (item.when.eq === 'list') return listCondition();
    throw new Error(`no XTCE condition for payload ${item.when.eq}`);
  }
  // the last housekeeping channel came with protocol 2
  if (apid === 1) {
    const last = `channels.${MAX_CHANNELS - 1}.`;
    const inLast = items.filter((i) => i.path.startsWith(last));
    if (inLast.includes(item)) return atLeast(Math.max(...items.map(end)));
  }
  return undefined;
}

const LIST_ENTRY_BYTES = 18;
/** An empty list, or one with at least one entry. */
function listCondition(): Node {
  return el('IncludeCondition', {}, el('BooleanExpression', {}, el('ORedConditions', {},
    condition('==', lengthField(6 + 1)), condition('>=', lengthField(6 + 1 + LIST_ENTRY_BYTES)))));
}

/** The entries of a telemetry container, with the gap before any that does not follow the one before it. */
function tmEntries(apid: number, types: Types, parameters: Node[]): Node[] {
  // the trailing items of housekeeping are placed after the seventh channel; in a packet of six they follow the sixth
  const items = expandLayout(apid).sort((a, b) => a.off - b.off || (a.bit ?? 0) - (b.bit ?? 0));
  let at = 0;
  const entries = items.map((item) => {
    const name = parameterName(apid, item.id);
    parameters.push(parameter(name, itemType(types, item), item.desc, item.id));
    const bits = item.bit !== undefined ? 1 : TYPE_SIZE[item.type] * 8;
    const start = item.off * 8 + (item.bit ?? 0);
    // bits are counted from the most significant end on the wire, from the least significant in the dictionary
    const wire = item.bit === undefined ? start : item.off * 8 + 7 - item.bit;
    return { item, name, wire, bits };
  });
  entries.sort((a, b) => a.wire - b.wire);
  const nodes: Node[] = [];
  for (const { item, name, wire, bits } of entries) {
    // items of the verification payloads share their offset: each starts where the fields before the payload end
    const gap = item.when ? 0 : wire - at;
    if (gap < 0) throw new Error(`${name} overlaps the item before it`);
    const when = includeCondition(apid, item, items);
    nodes.push(el('ParameterRefEntry', { parameterRef: name },
      gap ? el('LocationInContainerInBits', { referenceLocation: 'previousEntry' }, el('FixedValue', {}, String(gap))) : undefined,
      when));
    if (!item.when) at = wire + bits;
  }
  return nodes;
}

/** The records of a LIST_IMAGES answer: the dictionary names only their count, the fields are those of PROTOCOL.md. */
function imageList(types: Types, parameters: Node[]): { entry: Node; container: Node } {
  const fields: [string, number, string, string | undefined][] = [
    ['imageId', 16, 'Id of the stored image.', undefined],
    ['length', 32, 'Length of the image.', 'bytes'],
    ['crc32', 32, 'CRC-32 of the image.', undefined],
    ['capturedUtcMs', 64, 'Capture time, sent as Unix epoch milliseconds.', 'ms'],
  ];
  const refs = fields.map(([id, bits, description, unit]) => {
    const name = `VER_list_entry_${id}`;
    parameters.push(parameter(name, id === 'capturedUtcMs' ? timeType(types) : intType(types, bits, unit), description, `list.entry.${id}`));
    return el('ParameterRefEntry', { parameterRef: name });
  });
  const container = el('SequenceContainer', { name: 'ListImagesEntry', shortDescription: 'One stored image of a LIST_IMAGES answer.' }, el('EntryList', {}, ...refs));
  const entry = el('ContainerRefEntry', { containerRef: 'ListImagesEntry' },
    el('RepeatEntry', {}, el('Count', {}, el('DynamicValue', {}, el('ParameterInstanceRef', { parameterRef: 'VER_list_count' })))),
    listCondition());
  return { entry, container };
}

/** The GET_IMAGE answer of a craft that sends files, as PROTOCOL.md gives it: the dictionary has no layout for it. */
function fileAnswer(types: Types, parameters: Node[]): Node[] {
  const fields: [string, number, string][] = [
    ['imageId', 16, 'The image that comes as a file.'],
    ['zero', 16, 'Zero.'],
    ['transaction', 32, 'CFDP transaction sequence number that carries it.'],
  ];
  return fields.map(([id, bits, description]) => {
    const name = `VER_getImageFile_${id}`;
    parameters.push(parameter(name, intType(types, bits), description));
    return el('ParameterRefEntry', { parameterRef: name }, el('IncludeCondition', {}, comparison('CCSDS_PKT_LEN', lengthField(6 + 8))));
  });
}

/** APID 13 (PROTOCOL.md, "Pictures by CFDP"): no secondary header, one CFDP PDU. */
function filePdu(types: Types, parameters: Node[]): Node {
  const type = types.add('file_pdu', () => el('BinaryParameterType', { name: 'file_pdu' },
    el('BinaryDataEncoding', {}, el('SizeInBits', {}, el('DynamicValue', {},
      el('ParameterInstanceRef', { parameterRef: 'CCSDS_PKT_LEN' }), el('LinearAdjustment', { slope: 8, intercept: 8 }))))));
  parameters.push(parameter('FILE_PDU', type, 'One CFDP PDU (CCSDS 727.0-B-5).'));
  return el('SequenceContainer', { name: safe(apidName(13)), shortDescription: 'APID 13, on demand.' },
    el('EntryList', {}, el('ParameterRefEntry', { parameterRef: 'FILE_PDU' })),
    el('BaseContainer', { containerRef: 'CCSDS_SpacePacket' }, el('RestrictionCriteria', {}, el('ComparisonList', {},
      comparison('CCSDS_VERSION', 0), comparison('CCSDS_TYPE', 0), comparison('CCSDS_SEC_HDR', 0), comparison('CCSDS_APID', 13)))));
}

/** The primary header, common to both directions. */
const HEADER: [string, number, string][] = [
  ['CCSDS_VERSION', 3, 'Packet version number, 0.'],
  ['CCSDS_TYPE', 1, '0 telemetry, 1 telecommand.'],
  ['CCSDS_SEC_HDR', 1, 'Secondary header flag, 1; 0 in a file packet.'],
  ['CCSDS_APID', 11, 'Application process identifier.'],
  ['CCSDS_SEQ_FLAGS', 2, '3: unsegmented.'],
  ['CCSDS_SEQ_COUNT', 14, 'Per APID and sender, wraps 16383 to 0.'],
  ['CCSDS_PKT_LEN', 16, 'Bytes of the data field minus one.'],
];

function telemetry(): Node {
  const types = new Types();
  const parameters: Node[] = [];
  const ref = (parameterRef: string) => el('ParameterRefEntry', { parameterRef });
  const restrict = (containerRef: string, ...comparisons: Node[]) => el('BaseContainer', { containerRef },
    el('RestrictionCriteria', {}, comparisons.length === 1 ? comparisons[0] : el('ComparisonList', {}, ...comparisons)));

  for (const [name, bits, description] of HEADER) parameters.push(parameter(name, intType(types, bits), description));
  parameters.push(parameter('TM_UTC_MS', timeType(types), 'Time the content was sampled, sent as Unix epoch milliseconds.'));
  parameters.push(parameter('TM_PLAYBACK', boolType(types, 1), 'Recorded during loss of contact and sent later.'));

  const containers: Node[] = [
    el('SequenceContainer', { name: 'CCSDS_SpacePacket', abstract: true }, el('EntryList', {}, ...HEADER.map(([name]) => ref(name)))),
    el('SequenceContainer', { name: 'TM_Packet', abstract: true, shortDescription: 'A telemetry packet with its secondary header.' },
      el('EntryList', {}, ref('TM_UTC_MS'),
        el('ParameterRefEntry', { parameterRef: 'TM_PLAYBACK' }, el('LocationInContainerInBits', { referenceLocation: 'previousEntry' }, el('FixedValue', {}, '7')))),
      restrict('CCSDS_SpacePacket', comparison('CCSDS_VERSION', 0), comparison('CCSDS_TYPE', 0), comparison('CCSDS_SEC_HDR', 1))),
  ];

  for (const apid of TM_APIDS) {
    const entries = tmEntries(apid, types, parameters);
    if (apid === 9) {
      const list = imageList(types, parameters);
      entries.push(list.entry, ...fileAnswer(types, parameters));
      containers.push(list.container);
    }
    const rate = apidRateHz(apid);
    containers.push(el('SequenceContainer', { name: safe(apidName(apid)), shortDescription: `APID ${apid}, ${rate === null ? 'on demand' : `${rate} Hz`}.` },
      el('LongDescription', {}, layoutDescription(apid)),
      el('EntryList', {}, ...entries),
      restrict('TM_Packet', comparison('CCSDS_APID', apid))));
  }
  containers.push(filePdu(types, parameters));
  return el('TelemetryMetaData', {}, el('ParameterTypeSet', {}, ...types.all()), el('ParameterSet', {}, ...parameters), el('ContainerSet', {}, ...containers));
}

// --- commands --------------------------------------------------------------------------------------------------------------------------

const APID_COMMAND = 5;

function argumentType(types: Types, command: string, a: CommandArg): string {
  if (a.values) {
    const name = `enum_${a.id}`;
    const values = ARG_ENUM[a.id] ? dict.enums[ARG_ENUM[a.id]] : a.values;
    return types.add(name, () => el('EnumeratedArgumentType', { name }, intEncoding(TYPE_SIZE[a.type] * 8), enumList(values)));
  }
  const name = safe(`${command}_${a.id}`);
  if (a.type === 'f32') return types.add(name, () => el('FloatArgumentType', { name, sizeInBits: 32 }, unitSet(a.unit), floatEncoding()));
  const bits = TYPE_SIZE[a.type] * 8;
  // the dictionary gives no upper end of the channel index: it is the last housekeeping channel
  const max = a.id === 'channel' ? MAX_CHANNELS - 1 : a.max;
  return types.add(name, () => intArgumentType(name, bits, a.unit, a.min, max));
}

function intArgumentType(name: string, bits: number, unit?: string, min?: number, max?: number): Node {
  const range = min === undefined && max === undefined ? undefined : el('ValidRangeSet', {}, el('ValidRange', { minInclusive: min, maxInclusive: max }));
  return el('IntegerArgumentType', { name, signed: false, sizeInBits: bits }, unitSet(unit), intEncoding(bits), range);
}

const fixed = (name: string, value: number, bits: number) =>
  el('FixedValueEntry', { name, binaryValue: value.toString(16).toUpperCase().padStart(2 * Math.ceil(bits / 8), '0'), sizeInBits: bits });
const argumentEntry = (argumentRef: string) => el('ArgumentRefEntry', { argumentRef });
const argument = (name: string, type: string, description: string) => el('Argument', { name, argumentTypeRef: type, shortDescription: description });

/** The packet data length of a command with these argument bytes: u64 time, u32 command id and u8 opcode come first. */
const commandLength = (args: CommandArg[]) => 8 + 4 + 1 + args.reduce((sum, a) => sum + TYPE_SIZE[a.type], 0) - 1;

/** length: the packet data length of a command of fixed length; without it the sender gives the argument. */
interface Meta { name: string; command: CommandEntry; description: string; args: Node[]; entries: Node[]; length?: number }

function metaCommand(m: Meta): Node {
  const { command } = m;
  return el('MetaCommand', { name: m.name, shortDescription: m.description },
    el('LongDescription', {}, `${command.rules} Sent on the ${command.channel} channel.`),
    el('BaseMetaCommand', { metaCommandRef: 'TC_Command' }, m.length === undefined ? undefined
      : el('ArgumentAssignmentList', {}, el('ArgumentAssignment', { argumentName: 'CCSDS_PKT_LEN', argumentValue: String(m.length) }))),
    group('ArgumentList', m.args),
    el('CommandContainer', { name: `${m.name}_Container` },
      el('EntryList', {}, fixed('opcode', command.opcode, 8), ...m.entries),
      el('BaseContainer', { containerRef: 'TC_Command' })),
    command.hazard ? el('DefaultSignificance', { consequenceLevel: 'critical', reasonForWarning: command.hazard }) : undefined);
}

function commands(): Node {
  const types = new Types();
  const uint = (name: string, bits: number, unit?: string) => types.add(name, () => intArgumentType(name, bits, unit));

  const base = el('MetaCommand', { name: 'TC_Command', abstract: true, shortDescription: 'The header of every command packet.' },
    el('ArgumentList', {},
      argument('CCSDS_SEQ_COUNT', uint('tc_u14', 14), 'Sequence count, set by the sender.'),
      argument('CCSDS_PKT_LEN', uint('tc_u16', 16), 'Bytes of the data field minus one. Assigned by each command of fixed length, else set by the sender.'),
      argument('TC_UTC_MS', types.add('unix_ms', () => el('AbsoluteTimeArgumentType', { name: 'unix_ms' }, ...timeContent())), 'Time of issue, sent as Unix epoch milliseconds.'),
      argument('commandId', uint('tc_u32', 32), 'Chosen by the ground, unique per mission.')),
    el('CommandContainer', { name: 'TC_Command' },
      el('EntryList', {},
        fixed('CCSDS_VERSION', 0, 3), fixed('CCSDS_TYPE', 1, 1), fixed('CCSDS_SEC_HDR', 1, 1), fixed('CCSDS_APID', APID_COMMAND, 11),
        fixed('CCSDS_SEQ_FLAGS', 3, 2),
        ...['CCSDS_SEQ_COUNT', 'CCSDS_PKT_LEN', 'TC_UTC_MS', 'commandId'].map(argumentEntry))));

  const metas: Node[] = [base];
  for (const c of dict.commands) {
    const required = c.args.filter((a) => !a.optional);
    const args = required.map((a) => argument(a.id, argumentType(types, c.name, a), a.desc));
    const entries = required.map((a) => argumentEntry(a.id));
    metas.push(metaCommand({ name: c.name, command: c, description: c.description, args, entries, length: commandLength(required) }));

    // XTCE cannot say that a trailing argument may be left out, so each longer form is a command of its own
    for (const a of c.args.filter((x) => x.optional)) {
      if (c.name !== 'SET_MODE' || a.id !== 'engineeringIntervalS') throw new Error(`no XTCE form for optional ${c.name} ${a.id}`);
      // the interval form is valid for POWER_SAVE only
      const powerSave = Number(Object.keys(dict.enums.mode).find((k) => dict.enums.mode[k] === 'POWER_SAVE'));
      metas.push(metaCommand({
        name: 'SET_MODE_POWER_SAVE_INTERVAL', command: c, description: 'SET_MODE to POWER_SAVE with the engineering sample interval.',
        args: [argument(a.id, argumentType(types, c.name, a), a.desc)],
        entries: [fixed('mode', powerSave, 8), argumentEntry(a.id)], length: commandLength([...required, a]),
      }));
    }
    // the chunk ranges of GET_IMAGE are in PROTOCOL.md, not in the dictionary's argument list
    if (c.name === 'GET_IMAGE') {
      const chunk = uint('tc_chunk', 16);
      types.add('chunk_range', () => el('AggregateArgumentType', { name: 'chunk_range' }, el('MemberList', {},
        el('Member', { name: 'firstChunk', typeRef: chunk }), el('Member', { name: 'chunks', typeRef: chunk }))));
      types.add('chunk_ranges', () => el('ArrayArgumentType', { name: 'chunk_ranges', arrayTypeRef: 'chunk_range' },
        el('DimensionList', {}, el('Dimension', {},
          el('StartingIndex', {}, el('FixedValue', {}, '0')),
          el('EndingIndex', {}, el('DynamicValue', {}, el('ArgumentInstanceRef', { argumentRef: 'rangeCount' }), el('LinearAdjustment', { slope: 1, intercept: -1 })))))));
      const count = types.add('range_count', () => intArgumentType('range_count', 8, undefined, 1, MAX_RANGES));
      metas.push(metaCommand({
        name: 'GET_IMAGE_RANGES', command: c, description: 'GET_IMAGE for some chunks of an image only.',
        args: [...args, argument('rangeCount', count, 'Number of ranges. Not sent: the packet length tells it.'), argument('imageRanges', 'chunk_ranges', 'First chunk and number of chunks of each range.')],
        entries: [...entries, el('ArrayArgumentRefEntry', { argumentRef: 'imageRanges' })],
      }));
    }
  }
  return el('CommandMetaData', {}, el('ArgumentTypeSet', {}, ...types.all()), el('MetaCommandSet', {}, ...metas));
}

/** The whole XTCE file as text. The same dictionary always gives the same bytes. */
export function klsatXtce(): string {
  const root = el('SpaceSystem', { xmlns: XTCE_NAMESPACE, name: 'KLSAT', shortDescription: `KLSAT protocol ${dict.protocol}. Generated from the mission dictionary; do not edit.` },
    el('Header', { version: String(dict.protocol), validationStatus: 'Working' }),
    telemetry(),
    commands());
  return `<?xml version="1.0" encoding="UTF-8"?>\n${render(root, '')}\n`;
}
