import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import dictionary from '../protocol/dictionary.json';
import { decode, encode, encodeFilePdu, fromHex, toHex, OPCODE_NAMES } from '../src/codec';
import type { Command, Packet } from '../src/codec';
import { apidName, expandLayout, itemValues, TM_APIDS } from '../src/layout';
import { klsatXtce } from '../src/xtce';
import { child, xtceReader } from './xtce-reader';

const committed = readFileSync(new URL('../xtce/klsat.xtce.xml', import.meta.url), 'utf8');
const fixtures: { name: string; hex: string }[] = JSON.parse(readFileSync(new URL('../protocol/fixtures.json', import.meta.url), 'utf8'));
const xtce = xtceReader(committed);

/** The fixtures that the codec decodes; the others are invalid on purpose, or are APID 12, which has no layout. */
const packets = fixtures.flatMap((f) => {
  if (f.name.startsWith('invalid-') || f.name.startsWith('link-security-')) return [];
  return [{ ...f, packet: decode(fromHex(f.hex)) as Packet }];
});
const telemetry = packets.filter((f) => f.packet.kind !== 'command');
const commands = packets.filter((f) => f.packet.kind === 'command');

const APID_OF: Record<string, number> = { housekeeping: 1, sensors: 2, attitude: 3, imageChunk: 8, verification: 9, gps: 10, craftStatus: 11 };
const num = (v: unknown) => (typeof v === 'boolean' ? Number(v) : v);

describe('XTCE file', () => {
  it('is the one the dictionary gives (npm run xtce writes it)', () => {
    expect(committed.replace(/\r\n/g, '\n') === klsatXtce()).toBe(true);
  });

  it('decodes a file packet and the GET_IMAGE answer that names its transaction', () => {
    const read = (bytes: Uint8Array) => new Map(xtce.decode(bytes).values.map((v) => [v.name, v.value]));
    expect(read(encodeFilePdu(fromHex('2408abcd'), 7, 0)).get('FILE_PDU')).toBe('2408abcd');
    const answer = read(encode({ kind: 'verification', seq: 1, utcMs: 1000, playback: false, commandId: 9, stage: 2, reason: 0, payload: { type: 'getImageFile', imageId: 3, transaction: 70000 } } as Packet));
    expect([answer.get('VER_getImageFile_imageId'), answer.get('VER_getImageFile_transaction')]).toEqual([3, 70000]);
  });

  it('decodes every telemetry fixture by the containers alone, to the values of the codec', () => {
    expect(new Set(telemetry.map((f) => f.packet.kind))).toEqual(new Set(Object.keys(APID_OF)));
    for (const { name, hex, packet } of telemetry) {
      if (packet.kind === 'command') continue;
      const bytes = fromHex(hex);
      const apid = APID_OF[packet.kind];
      const read = xtce.decode(bytes);
      const byName = new Map(read.values.map((v) => [v.name, v.value]));
      expect([byName.get('CCSDS_APID'), byName.get('CCSDS_SEQ_COUNT'), byName.get('TM_UTC_MS'), byName.get('TM_PLAYBACK')], name)
        .toEqual([apid, packet.seq, packet.utcMs * 0.001, Number(packet.playback)]);
      expect(byName.get('CCSDS_PKT_LEN'), name).toBe(bytes.length - 7);

      const own = read.values.filter((v) => v.alias !== undefined && !v.alias.startsWith('list.entry.'));
      const expected = itemValues(apid, packet, bytes).filter((v) => v.present);
      expect(own.map((v) => v.alias).sort(), name).toEqual(expected.map((v) => v.item.id).sort());
      for (const { item, value, raw } of expected) {
        const got = own.find((v) => v.alias === item.id)!.value;
        const at = `${name} ${item.id}`;
        if (item.type === 'bytes') expect(got, at).toBe((packet as { dataHex: string }).dataHex);
        else if (value === null) expect(got, at).toBeNaN();
        else {
          expect(got, at).toBe(num(value));
          if (item.bit === undefined && item.path !== 'thermal.heaterOn') expect(got, at).toBe(raw);
        }
      }

      const listed = read.values.filter((v) => v.alias?.startsWith('list.entry.'));
      const images = packet.kind === 'verification' && packet.payload.type === 'list' ? packet.payload.images : [];
      expect(listed.map((v) => v.value), name).toEqual(images.flatMap((i) => [i.imageId, i.length, i.crc32, i.capturedUtcMs * 0.001]));
    }
  });

  /** The command of the file and its argument values for a command packet of the codec. */
  function call(c: Command, length: number): { name: string; values: Record<string, number | number[][]> } {
    const values: Record<string, number | number[][]> = { CCSDS_SEQ_COUNT: c.seq, TC_UTC_MS: c.utcMs * 0.001, commandId: c.commandId };
    const fields: Record<string, unknown> = {
      mode: c.mode, engineeringIntervalS: c.engineeringIntervalS, imageId: c.imageId, channel: c.channel, value: c.value, durationS: c.durationS,
      receiver: c.gpsReceiver, realCoordinates: c.gpsReal, fault: c.fault, active: c.active, target: c.pointing, item: c.item, setting: c.setting,
    };
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) values[k] = Number(v);
    let name: string = OPCODE_NAMES[c.opcode];
    if (c.engineeringIntervalS !== undefined) name = 'SET_MODE_POWER_SAVE_INTERVAL';
    // the one command of variable length; the others assign their packet data length themselves
    if (c.imageRanges) { name = 'GET_IMAGE_RANGES'; Object.assign(values, { CCSDS_PKT_LEN: length - 7, rangeCount: c.imageRanges.length, imageRanges: c.imageRanges }); }
    return { name, values };
  }

  it('encodes every command fixture to the bytes of the codec', () => {
    expect(commands.length).toBeGreaterThan(10);
    for (const { name, hex, packet } of commands) {
      const c = call(packet as Command, hex.length / 2);
      expect(toHex(xtce.encode(c.name, c.values)), name).toBe(hex);
    }
  });

  it('has every command of the dictionary, the longer forms too', () => {
    const header = { kind: 'command' as const, seq: 16383, utcMs: 1797638400123, commandId: 4294967295 };
    const each: Partial<Command>[] = [
      {}, { mode: 1 }, {}, {}, { imageId: 65535 }, { channel: 6, value: -1.5, durationS: 600 }, { channel: 0 },
      { gpsReceiver: true, gpsReal: false }, { fault: 11, active: true }, { pointing: 2 }, { item: 4, setting: 1 },
    ];
    const forms = [
      ...dictionary.commands.map((c, i) => ({ ...header, opcode: c.opcode, ...each[i] })),
      { ...header, opcode: 2, mode: 2, engineeringIntervalS: 900 },
      { ...header, opcode: 5, imageId: 3, imageRanges: [[0, 2], [7, 1]] as [number, number][] },
    ];
    for (const p of forms) {
      const bytes = encode(p);
      const c = call(p, bytes.length);
      expect(toHex(xtce.encode(c.name, c.values)), c.name).toBe(toHex(bytes));
    }
    expect([...xtce.metas.keys()].filter((n) => n !== 'TC_Command').length).toBe(forms.length);
  });

  it('gives the valid ranges of the arguments', () => {
    const base = { CCSDS_SEQ_COUNT: 0, TC_UTC_MS: 0, commandId: 1 };
    const bad: [string, Record<string, number | number[][]>][] = [
      ['SET_MODE', { mode: 3 }], ['GET_IMAGE', { imageId: 0 }], ['SET_OVERRIDE', { channel: 7, value: 0, durationS: 1 }],
      ['SET_OVERRIDE', { channel: 0, value: 0, durationS: 601 }], ['SET_FAULT', { fault: 12, active: 1 }], ['SET_EQUIPMENT', { item: 1, setting: 3 }],
      ['GET_IMAGE_RANGES', { CCSDS_PKT_LEN: 0, imageId: 1, rangeCount: 33, imageRanges: [] }],
    ];
    for (const [name, values] of bad) expect(() => xtce.encode(name, { ...base, ...values }), name).toThrow(/range|list/);
  });

  it('puts the yellow and red limits on the effective channel values', () => {
    for (const c of dictionary.channels) {
      const type = xtce.types.get(xtce.parameters.get(c.id.includes('_') ? c.id : `HK_${c.id}`)!.attrs.parameterTypeRef)!;
      const ranges = child(type, 'DefaultAlarm') && child(child(type, 'DefaultAlarm')!, 'StaticAlarmRanges')!;
      const read = (tag: string) => {
        const r = ranges && child(ranges, tag);
        return [r?.attrs.minInclusive, r?.attrs.maxInclusive].map((v) => (v === undefined ? null : Number(v)));
      };
      expect(read('WarningRange'), c.id).toEqual([c.yellowLow, c.yellowHigh]);
      expect(read('CriticalRange'), c.id).toEqual([c.redLow, c.redHigh]);
    }
  });

  const unitOf = (type: ReturnType<typeof xtceReader>['root']) => child(type, 'UnitSet')?.kids[0].text;
  const labelsOf = (type: ReturnType<typeof xtceReader>['root']) =>
    Object.fromEntries(child(type, 'EnumerationList')!.kids.map((k) => [k.attrs.value, k.attrs.label]));
  const enums = dictionary.enums as unknown as Record<string, Record<string, string>>;

  it('gives the units and enumeration labels of the telemetry items', () => {
    for (const apid of TM_APIDS) {
      const items = new Map(expandLayout(apid).map((i) => [i.id, i]));
      const container = xtce.containers.get(apidName(apid).replace(/[^A-Za-z0-9_-]/g, '_'))!;
      let seen = 0;
      for (const entry of child(container, 'EntryList')!.kids) {
        if (entry.tag !== 'ParameterRefEntry') continue;
        const parameter = xtce.parameters.get(entry.attrs.parameterRef)!;
        const alias = child(parameter, 'AliasSet');
        if (!alias) continue; // the GET_IMAGE answer by file has no dictionary item
        const item = items.get(alias.kids[0].attrs.alias)!;
        const type = xtce.types.get(parameter.attrs.parameterTypeRef)!;
        expect(unitOf(type), item.id).toBe(item.unit);
        if (item.enum) expect(labelsOf(type), item.id).toEqual(enums[item.enum]);
        seen++;
      }
      expect(seen).toBe(items.size);
    }
    for (const c of dictionary.channels) {
      const type = xtce.types.get(xtce.parameters.get(c.id.includes('_') ? c.id : `HK_${c.id}`)!.attrs.parameterTypeRef)!;
      expect(unitOf(type) ?? '', c.id).toBe(c.unit.replace('degC', '\u00b0C'));
    }
  });

  it('gives the units and enumeration labels of the arguments', () => {
    // the arguments whose labels are an enum of the dictionary; the others list their values themselves
    const enumOf: Record<string, string> = { mode: 'mode', fault: 'fault', target: 'pointing', item: 'equipment' };
    for (const command of dictionary.commands) {
      for (const a of command.args as { id: string; unit?: string; optional?: boolean; values?: Record<string, string> }[]) {
        const meta = xtce.metas.get(a.optional ? 'SET_MODE_POWER_SAVE_INTERVAL' : command.name)!;
        const argument = child(meta, 'ArgumentList')!.kids.find((k) => k.attrs.name === a.id)!;
        const type = xtce.argumentTypes.get(argument.attrs.argumentTypeRef)!;
        const at = `${command.name} ${a.id}`;
        expect(unitOf(type), at).toBe(a.unit);
        if (a.values) expect(labelsOf(type), at).toEqual(enumOf[a.id] ? enums[enumOf[a.id]] : a.values);
      }
    }
  });

  it('names only things that are there', () => {
    const walk = (n: typeof xtce.root): void => {
      const a = n.attrs;
      if (a.parameterTypeRef) expect(xtce.types.has(a.parameterTypeRef), a.parameterTypeRef).toBe(true);
      if (a.parameterRef) expect(xtce.parameters.has(a.parameterRef), a.parameterRef).toBe(true);
      if (a.metaCommandRef) expect(xtce.metas.has(a.metaCommandRef), a.metaCommandRef).toBe(true);
      n.kids.forEach(walk);
    };
    walk(xtce.root);
  });
});
