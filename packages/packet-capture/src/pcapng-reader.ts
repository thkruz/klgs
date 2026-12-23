import { ipv4Text } from './addresses';
import { view } from './bytes';
import { BLOCK, BYTE_ORDER_MAGIC, OPT, TLS_KEY_LOG } from './pcapng-format';
import type { ReadInterface, ReadSection } from './pcapng-format';

interface Option { code: number; value: Uint8Array }

/** Text up to the first zero byte (section 3.5: readers treat a zero byte as the end of the string). */
function decode(b: Uint8Array): string {
  const end = b.indexOf(0);
  return new TextDecoder().decode(end < 0 ? b : b.subarray(0, end));
}

/** Reads one block body. Every read is checked against the end of the block. */
class Body {
  at = 0;
  readonly bytes: Uint8Array;
  readonly little: boolean;
  private readonly fileOffset: number;
  constructor(bytes: Uint8Array, little: boolean, fileOffset: number) { this.bytes = bytes; this.little = little; this.fileOffset = fileOffset; }

  get left(): number { return this.bytes.length - this.at; }

  take(n: number): Uint8Array {
    if (n > this.left) throw new RangeError(`the block at byte ${this.fileOffset} is too short for its contents`);
    this.at += n;
    return this.bytes.subarray(this.at - n, this.at);
  }

  /** Takes n bytes and the padding up to the next multiple of four. */
  takePadded(n: number): Uint8Array {
    const b = this.take(n);
    this.at = Math.min(this.bytes.length, this.at + ((4 - (n % 4)) % 4));
    return b;
  }

  u16(): number { return view(this.take(2)).getUint16(0, this.little); }
  u32(): number { return view(this.take(4)).getUint32(0, this.little); }

  /** The options up to the end marker or the end of the block. */
  options(): Option[] {
    const out: Option[] = [];
    while (this.left >= 4) {
      const code = this.u16();
      const length = this.u16();
      if (code === OPT.END) break;
      out.push({ code, value: this.takePadded(length) });
    }
    return out;
  }
}

const commentsOf = (options: Option[]): string[] => options.filter((o) => o.code === OPT.COMMENT).map((o) => decode(o.value));
function textOf(options: Option[], code: number): string | undefined {
  const found = options.find((o) => o.code === code);
  return found && decode(found.value);
}

/** Nanoseconds since 1970. Digits finer than a nanosecond are dropped. */
function toNs(high: number, low: number, i: ReadInterface): bigint {
  const ticks = (BigInt(high) << 32n) | BigInt(low);
  const power = BigInt(i.timeResolution & 0x7f);
  const ns = i.timeResolution & 0x80 ? (ticks * 1_000_000_000n) >> power : (ticks * 1_000_000_000n) / 10n ** power;
  return ns + i.timeOffsetS * 1_000_000_000n;
}

function readSectionHeader(b: Body): ReadSection {
  b.take(4);
  const major = b.u16();
  const minor = b.u16();
  // Section 4.1: minor version 2 means the same as 0.
  if (major !== 1 || (minor !== 0 && minor !== 2)) throw new RangeError(`PCAPNG version ${major}.${minor} is not supported`);
  b.take(8);
  const options = b.options();
  return {
    byteOrder: b.little ? 'little' : 'big',
    comments: commentsOf(options),
    hardware: textOf(options, OPT.SHB_HARDWARE), os: textOf(options, OPT.SHB_OS), application: textOf(options, OPT.SHB_APPLICATION),
    interfaces: [], names: [], tlsKeyLog: '', packets: [], otherComments: [], skippedBlocks: [],
  };
}

function readInterface(b: Body): ReadInterface {
  const linkType = b.u16();
  b.take(2);
  const snapLength = b.u32();
  const options = b.options();
  const resolution = options.find((o) => o.code === OPT.IF_TSRESOL && o.value.length === 1);
  const offset = options.find((o) => o.code === OPT.IF_TSOFFSET && o.value.length === 8);
  return {
    name: textOf(options, OPT.IF_NAME), description: textOf(options, OPT.IF_DESCRIPTION), comments: commentsOf(options),
    linkType, snapLength,
    timeResolution: resolution ? resolution.value[0] : 6,
    timeOffsetS: offset ? view(offset.value).getBigInt64(0, b.little) : 0n,
  };
}

function interfaceOf(s: ReadSection, id: number): ReadInterface {
  const found = s.interfaces[id];
  if (!found) throw new RangeError(`packet refers to interface ${id}, which does not exist`);
  return found;
}

/** Enhanced Packet Blocks, and the obsolete Packet Block, which differs only in its first word. */
function readPacket(b: Body, s: ReadSection, obsolete: boolean): void {
  const interfaceId = obsolete ? b.u16() : b.u32();
  if (obsolete) b.take(2);
  const timeNs = toNs(b.u32(), b.u32(), interfaceOf(s, interfaceId));
  const captured = b.u32();
  const originalLength = b.u32();
  const data = b.takePadded(captured).slice();
  s.packets.push({ timeNs, data, interfaceId, originalLength, comments: commentsOf(b.options()) });
}

function readSimplePacket(b: Body, s: ReadSection): void {
  const { snapLength } = interfaceOf(s, 0);
  const originalLength = b.u32();
  const captured = snapLength ? Math.min(snapLength, originalLength) : originalLength;
  s.packets.push({ timeNs: null, data: b.take(captured).slice(), interfaceId: 0, originalLength, comments: [] });
}

/** Keeps IPv4 records. Other record types are passed over. */
function readNames(b: Body, s: ReadSection): void {
  while (b.left >= 4) {
    const type = b.u16();
    const length = b.u16();
    if (type === 0) break;
    const value = b.takePadded(length);
    if (type !== 1 || length < 5) continue;
    const names = new TextDecoder().decode(value.subarray(4)).split('\0').filter(Boolean);
    s.names.push({ ip: ipv4Text(value), names });
  }
}

function readSecrets(b: Body, s: ReadSection): void {
  const type = b.u32();
  const data = b.takePadded(b.u32());
  if (type !== TLS_KEY_LOG) return;
  const log = new TextDecoder().decode(data);
  s.tlsKeyLog += s.tlsKeyLog && !s.tlsKeyLog.endsWith('\n') ? `\n${log}` : log;
}

function readBlock(type: number, b: Body, s: ReadSection): void {
  if (type === BLOCK.INTERFACE) { s.interfaces.push(readInterface(b)); return; }
  if (type === BLOCK.PACKET || type === BLOCK.PACKET_OBSOLETE) { readPacket(b, s, type === BLOCK.PACKET_OBSOLETE); return; }
  if (type === BLOCK.SIMPLE_PACKET) { readSimplePacket(b, s); return; }
  if (type === BLOCK.NAMES) readNames(b, s);
  else if (type === BLOCK.SECRETS) readSecrets(b, s);
  else if (type === BLOCK.STATISTICS) b.take(12);
  else { s.skippedBlocks.push(type); return; }
  for (const comment of commentsOf(b.options())) s.otherComments.push({ blockType: type, comment });
}

/** Reads a PCAPNG file into its sections. Throws a RangeError when the file is damaged or cut short. */
export function readPcapng(file: Uint8Array): ReadSection[] {
  const sections: ReadSection[] = [];
  const v = view(file);
  let little = true;
  let at = 0;
  if (file.length < 12 || v.getUint32(0) !== BLOCK.SECTION) throw new RangeError('not a PCAPNG file');
  while (at < file.length) {
    if (file.length - at < 12) throw new RangeError(`the file is cut short at byte ${at}`);
    // The section header type reads the same in both byte orders, and the magic number gives the order.
    const isSection = v.getUint32(at) === BLOCK.SECTION;
    if (isSection) {
      little = v.getUint32(at + 8, true) === BYTE_ORDER_MAGIC;
      if (!little && v.getUint32(at + 8) !== BYTE_ORDER_MAGIC) throw new RangeError(`bad byte-order magic at byte ${at}`);
    }
    const length = v.getUint32(at + 4, little);
    if (length < 12 || length % 4) throw new RangeError(`bad block length ${length} at byte ${at}`);
    if (at + length > file.length) throw new RangeError(`the file is cut short at byte ${at}`);
    if (v.getUint32(at + length - 4, little) !== length) throw new RangeError(`the two lengths of the block at byte ${at} differ`);
    const body = new Body(file.subarray(at + 8, at + length - 4), little, at);
    if (isSection) sections.push(readSectionHeader(body));
    else readBlock(v.getUint32(at, little), body, sections[sections.length - 1]);
    at += length;
  }
  return sections;
}
