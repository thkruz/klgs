// Builds vectors/cfdp.json. Octets are hex strings and IDs are decimal strings.
// "hand" cases were worked out from the tables of the book, without the encoder.
import { decodePdu, encodePdu, fileChecksum, messageToUser, modularAdd } from '../src';
import type { Pdu } from '../src';
import { bytes, file, hex, pair } from './util';
import type { PairOptions } from './util';

export interface PduCase { name: string; source: string; bytes: string; fields: unknown }
export interface ChecksumCase { name: string; source: string; type: number; segments: { offset: number; data: string }[]; checksum: string }
export interface Exchange {
  name: string; source: string; file: string; segmentSize: number; maxPduSize: number;
  /** What a user of the library does, at the start of the step at `ms`. */
  actions?: Action[];
  /** `received` is there when the link changed the octets: the far end gets these, not `bytes`. */
  pdus: { ms: number; from: string; lost: boolean; type: string; bytes: string; received?: string }[];
}
export interface Action { ms: number; by: 'sender' | 'receiver'; action: 'cancel' | 'prompt'; response?: 'nak' | 'keepAlive' }
export interface RefusedCase { name: string; source: string; bytes: string }

export const json = (v: unknown): unknown =>
  v instanceof Uint8Array ? hex(v)
    : typeof v === 'bigint' ? v.toString()
    : Array.isArray(v) ? v.map(json)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, json(x)])) : v;

const ids = { crc: false, largeFile: false, segmentationControl: false, entityIdLength: 2, sequenceLength: 4, sourceId: '161', sequenceNumber: '7', destinationId: '1' };
const up = { ...ids, direction: 'toSender', mode: 'acknowledged' };
const down = { ...ids, direction: 'toReceiver', mode: 'acknowledged' };
const large = { crc: false, largeFile: true, segmentationControl: false, entityIdLength: 1, sequenceLength: 1, sourceId: '2', sequenceNumber: '3', destinationId: '4', direction: 'toReceiver', mode: 'unacknowledged' };
const h = (name: string, hexText: string, fields: object): PduCase => ({ name, source: 'hand', bytes: hexText.replace(/\s/g, ''), fields });
// Header of most cases: flags, data field length, ID lengths, source 0x00A1, sequence 7, destination 1.
const head = (flags: string, length: string) => `${flags} ${length} 13 00a1 00000007 0001`;

export const handPdus: PduCase[] = [
  h('metadata', `${head('20', '000e')} 07 00 0000000f 0161 0162 0202 4b4c`, { ...down, type: 'metadata', closureRequested: false, checksumType: 0, fileSize: 15, sourceName: 'a', destinationName: 'b', options: [{ type: 2, value: '4b4c' }] }),
  h('file data', `${head('30', '000a')} 00000006 060708090a0b`, { ...down, type: 'fileData', offset: 6, data: '060708090a0b' }),
  h('eof', `${head('20', '000a')} 04 00 181c2015 0000000f`, { ...down, type: 'eof', condition: 0, checksum: 0x181c2015, fileSize: 15 }),
  h('eof, cancel received', `${head('20', '000e')} 04 f0 0406080a 00000008 0602 00a1`, { ...down, type: 'eof', condition: 15, checksum: 0x0406080a, fileSize: 8, faultLocation: '161' }),
  h('finished, complete and retained', `${head('28', '0002')} 05 02`, { ...up, type: 'finished', condition: 0, delivery: 'complete', fileStatus: 'retained', filestoreResponses: [] }),
  h('ack of eof, active', `${head('28', '0003')} 06 40 01`, { ...up, type: 'ack', directive: 'eof', condition: 0, status: 'active' }),
  h('ack of finished, terminated', `${head('20', '0003')} 06 51 02`, { ...down, type: 'ack', directive: 'finished', condition: 0, status: 'terminated' }),
  h('nak, metadata and one gap', `${head('28', '0019')} 08 00000000 0000000f 00000000 00000000 00000006 0000000c`, { ...up, type: 'nak', scope: { start: 0, end: 15 }, requests: [{ start: 0, end: 0 }, { start: 6, end: 12 }] }),
  h('prompt for keep alive', `${head('20', '0002')} 09 80`, { ...down, type: 'prompt', response: 'keepAlive' }),
  h('keep alive', `${head('28', '0005')} 0c 0000000c`, { ...up, type: 'keepAlive', progress: 12 }),
  h('large file, one-octet IDs, class 1 eof', '25 000e 00 02 03 04  04 00 00000001 0000000100000000', { ...large, type: 'eof', condition: 0, checksum: 1, fileSize: 2 ** 32 }),
  h('large file nak', '29 0021 00 02 03 04  08 0000000000000000 0000000100000000 00000000ffffffff 0000000100000000', { ...large, direction: 'toSender', mode: 'acknowledged', type: 'nak', scope: { start: 0, end: 2 ** 32 }, requests: [{ start: 2 ** 32 - 1, end: 2 ** 32 }] }),
  h('file data with a 64-bit offset', '31 000c 00 02 03 04  0000000100000000 01020304', { ...large, mode: 'acknowledged', type: 'fileData', offset: 2 ** 32, data: '01020304' }),
  h('finished with a filestore response and a fault location', `${head('28', '000c')} 05 45 0104 00016100 0602 0001`, { ...up, type: 'finished', condition: 4, delivery: 'incomplete', fileStatus: 'rejected', filestoreResponses: [{ type: 1, value: '00016100' }], faultLocation: '1' }),
];

const r = (name: string, hexText: string): RefusedCase => ({ name, source: 'hand', bytes: hexText.replace(/\s/g, '') });

export const refused: RefusedCase[] = [
  r('CRC does not match', '22 000c 13 00a1 00000007 0001 04 00 181c2015 0000000f c188'),
  r('data field shorter than the length field says', `${head('20', '000b')} 04 00 181c2015 0000000f`),
  r('octets after the end of the data field', `${head('20', '000a')} 04 00 181c2015 0000000f 00`),
  r('version 2', `${head('40', '000a')} 04 00 181c2015 0000000f`),
  r('NAK that ends inside a segment request', `${head('28', '000d')} 08 00000000 0000000f 00000006`),
  r('unknown directive code', `${head('20', '0002')} 0d 00`),
];

function encoded(): PduCase[] {
  const base = { crc: false, largeFile: false, segmentationControl: false, sourceId: 161n, sequenceNumber: 7n, destinationId: 1n, entityIdLength: 2, sequenceLength: 4, mode: 'acknowledged' as const };
  const cases: [string, Pdu][] = [
    ['eof with CRC', { ...base, crc: true, direction: 'toReceiver', type: 'eof', condition: 0, checksum: 0x181c2015, fileSize: 15 }],
    ['file data with segment metadata and record boundaries', { ...base, direction: 'toReceiver', segmentationControl: true, type: 'fileData', offset: 0, data: file(5), segmentMetadata: { recordState: 3, metadata: file(2, 9) } }],
    ['eight-octet IDs', { ...base, sourceId: 0x0102030405060708n, destinationId: 1n, sequenceNumber: 0xffffffffffffffffn, entityIdLength: 8, sequenceLength: 8, direction: 'toReceiver', type: 'prompt', response: 'nak' }],
    ['metadata with a flow label', { ...base, mode: 'unacknowledged', direction: 'toReceiver', type: 'metadata', closureRequested: true, checksumType: 15, fileSize: 0, sourceName: '', destinationName: 'images/1.jpg', options: [messageToUser(file(3)), { type: 5, value: file(4) }] }],
    ['finished with a fault location', { ...base, direction: 'toSender', type: 'finished', condition: 5, delivery: 'incomplete', fileStatus: 'discarded', filestoreResponses: [], faultLocation: 1n }],
  ];
  return cases.map(([name, pdu]) => {
    const b = encodePdu(pdu);
    return { name, source: 'own code', bytes: hex(b), fields: json(decodePdu(b)) };
  });
}

const seg = (offset: number, data: string) => ({ offset, data });
const c = (name: string, source: string, type: number, segments: ChecksumCase['segments'], checksum: string): ChecksumCase => ({ name, source, type, segments, checksum });

export const checksums: ChecksumCase[] = [
  c('15 octets in three segments', 'hand, the example of annex F', 0, [seg(0, '000102030405'), seg(6, '060708090a0b'), seg(12, '0c0d0e')], '181c2015'),
  c('the same, last segment first', 'hand', 0, [seg(12, '0c0d0e'), seg(0, '000102030405'), seg(6, '060708090a0b')], '181c2015'),
  c('one segment that starts inside a word', 'hand', 0, [seg(6, '060708090a0b')], '08091012'),
  c('a short word is padded with zeros', 'hand', 0, [seg(0, '616263')], '61626300'),
  c('carry out of 32 bits is dropped', 'hand', 0, [seg(0, 'ffffffffffffffff')], 'fffffffe'),
  c('empty file', 'hand', 0, [], '00000000'),
  c('null checksum', 'hand', 15, [seg(0, '000102')], '00000000'),
];

export function checksumOf(k: ChecksumCase): string {
  let sum = 0;
  for (const s of k.segments) sum = k.type === 0 ? modularAdd(sum, s.offset, bytes(s.data)) : fileChecksum(k.type, bytes(s.data));
  return sum.toString(16).padStart(8, '0');
}

interface Scenario {
  name: string; size: number; maxPduSize?: number;
  lose?: PairOptions['lose'];
  tamper?: PairOptions['tamper'];
  request?: PairOptions['request'];
  actions?: Action[];
  /** The file is not meant to arrive whole. */
  fails?: boolean;
}

function exchange({ name, size, maxPduSize = 1100, lose, tamper, request, actions, fails }: Scenario): Exchange {
  const p = pair({
    data: file(size), settings: { segmentSize: 16, maxPduSize }, lose, tamper, request,
    act: (ms, sender, receiver) => {
      for (const a of actions ?? []) {
        if (a.ms !== ms) continue;
        const who = a.by === 'sender' ? sender : receiver!;
        if (a.action === 'cancel') who.cancel(ms);
        else sender.prompt(a.response!);
      }
    },
  });
  p.run();
  if (!p.sender.done || (!fails && hex(p.store.bytes()) !== hex(p.data))) throw new Error(`${name}: did not finish`);
  const kind = request?.acknowledged === false ? 'class 1' : 'class 2';
  return {
    name, source: `own code; ${kind}, one PDU each way every 100 ms, default timers`, file: hex(p.data), segmentSize: 16, maxPduSize,
    ...(actions ? { actions } : {}),
    pdus: p.log.map((s) => ({ ms: s.t, from: s.from, lost: s.lost, type: s.type, bytes: hex(s.bytes), ...(s.received ? { received: hex(s.received) } : {}) })),
  };
}

export function vectors(): { pdus: PduCase[]; checksums: ChecksumCase[]; exchanges: Exchange[]; refused: RefusedCase[] } {
  return {
    pdus: [...handPdus, ...encoded()],
    checksums,
    exchanges: [
      exchange({ name: 'two lost file data PDUs', size: 100, lose: (type, _, n) => type === 'fileData' && (n === 1 || n === 4) }),
      exchange({ name: 'lost Metadata, lost EOF and lost ACK of EOF', size: 40, lose: (type, from, n) => n === 0 && (type === 'metadata' || type === 'eof' || (type === 'ack' && from === 'receiver')) }),
      exchange({
        name: 'a NAK list in several PDUs, lost Finished and ACK of Finished', size: 192, maxPduSize: 64,
        lose: (type, from, n) => (type === 'fileData' && n < 12 && n % 2 === 0) || (n === 0 && (type === 'finished' || (type === 'ack' && from === 'sender'))),
      }),
      exchange({ name: 'cancel from the sender', size: 100, fails: true, actions: [{ ms: 400, by: 'sender', action: 'cancel' }] }),
      exchange({ name: 'cancel from the receiver', size: 100, fails: true, actions: [{ ms: 400, by: 'receiver', action: 'cancel' }] }),
      exchange({
        name: 'checksum failure, one File Data PDU changed on the way', size: 40, fails: true,
        tamper: (type, n, octets) => (type === 'fileData' && n === 1 ? Uint8Array.from(octets, (x, i) => (i === octets.length - 1 ? x ^ 0xff : x)) : undefined),
      }),
      exchange({
        name: 'prompts answered with a NAK and a Keep Alive', size: 160, lose: (type, _, n) => type === 'fileData' && n === 1,
        actions: [{ ms: 400, by: 'sender', action: 'prompt', response: 'nak' }, { ms: 700, by: 'sender', action: 'prompt', response: 'keepAlive' }],
      }),
      exchange({ name: 'class 1 with closure', size: 40, request: { acknowledged: false, closureRequested: true } }),
    ],
    refused,
  };
}
