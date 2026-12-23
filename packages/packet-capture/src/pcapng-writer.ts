import { ipv4Bytes } from './addresses';
import { checkUint, concat, view } from './bytes';
import { BLOCK, BYTE_ORDER_MAGIC, LINK_ETHERNET, OPT, TLS_KEY_LOG } from './pcapng-format';
import type { ByteOrder, CaptureInterface, CapturePacket, CaptureSection, NameRecord } from './pcapng-format';

const text = new TextEncoder();

const pad4 = (b: Uint8Array): Uint8Array => (b.length % 4 ? concat([b, new Uint8Array(4 - (b.length % 4))]) : b);

class SectionWriter {
  private readonly little: boolean;
  constructor(order: ByteOrder) { this.little = order === 'little'; }

  u16(...values: number[]): Uint8Array {
    const b = new Uint8Array(values.length * 2);
    values.forEach((v, i) => view(b).setUint16(i * 2, v, this.little));
    return b;
  }

  u32(...values: number[]): Uint8Array {
    const b = new Uint8Array(values.length * 4);
    values.forEach((v, i) => view(b).setUint32(i * 4, v, this.little));
    return b;
  }

  option(code: number, value: Uint8Array): Uint8Array {
    if (value.length > 0xffff) throw new RangeError(`option ${code} is ${value.length} bytes, the limit is 65535`);
    return concat([this.u16(code, value.length), pad4(value)]);
  }

  /** An option list with its end marker, or nothing when there are no options. */
  options(strings: [number, string | undefined][], comments: string[] = [], extra: Uint8Array[] = []): Uint8Array {
    const all: [number, string | undefined][] = [...comments.map((c): [number, string] => [OPT.COMMENT, c]), ...strings];
    const parts = all.flatMap(([code, s]) => {
      if (s === undefined) return [];
      if (s.includes('\0')) throw new RangeError('text in a capture file cannot contain a zero character');
      return [this.option(code, text.encode(s))];
    });
    parts.push(...extra);
    return parts.length ? concat([...parts, this.u16(OPT.END, 0)]) : new Uint8Array(0);
  }

  block(type: number, parts: Uint8Array[]): Uint8Array {
    const body = concat(parts);
    const length = body.length + 12;
    return concat([this.u32(type, length), body, this.u32(length)]);
  }

  /** Section 4.1. The section length is written as unknown (-1), as Wireshark does. */
  section(s: CaptureSection): Uint8Array {
    return this.block(BLOCK.SECTION, [
      this.u32(BYTE_ORDER_MAGIC), this.u16(1, 0), this.u32(0xffffffff, 0xffffffff),
      this.options([[OPT.SHB_HARDWARE, s.hardware], [OPT.SHB_OS, s.os], [OPT.SHB_APPLICATION, s.application]], s.comments),
    ]);
  }

  /** Section 4.2. */
  interface(i: CaptureInterface): Uint8Array {
    const resolution = this.option(OPT.IF_TSRESOL, Uint8Array.of(i.resolution === 'us' ? 6 : 9));
    return this.block(BLOCK.INTERFACE, [
      this.u16(checkUint(i.linkType ?? LINK_ETHERNET, 16, 'link type'), 0), this.u32(checkUint(i.snapLength ?? 0, 32, 'snap length')),
      this.options([[OPT.IF_NAME, i.name], [OPT.IF_DESCRIPTION, i.description]], i.comments, [resolution]),
    ]);
  }

  /** Section 4.5, IPv4 records only. */
  names(records: NameRecord[]): Uint8Array {
    const parts = records.map((r) => {
      if (!r.names.length || r.names.some((n) => !n || n.includes('\0'))) throw new RangeError(`${r.ip} needs at least one name, without zero characters`);
      const value = concat([ipv4Bytes(r.ip), ...r.names.map((n) => text.encode(`${n}\0`))]);
      return concat([this.u16(1, checkUint(value.length, 16, 'name record length')), pad4(value)]);
    });
    return this.block(BLOCK.NAMES, [...parts, this.u16(0, 0)]);
  }

  /** Section 4.7. */
  secrets(keyLog: string): Uint8Array {
    const data = text.encode(keyLog);
    return this.block(BLOCK.SECRETS, [this.u32(TLS_KEY_LOG, data.length), pad4(data)]);
  }

  /** Section 4.3. */
  packet(p: CapturePacket, interfaces: CaptureInterface[]): Uint8Array {
    const id = p.interfaceId ?? 0;
    const used = interfaces[id];
    if (!used) throw new RangeError(`packet refers to interface ${id}, which does not exist`);
    const time = used.resolution === 'us' ? p.timeNs / 1000n : p.timeNs;
    if (p.timeNs < 0n || time >= 1n << 64n) throw new RangeError(`packet time ${p.timeNs} does not fit in the file`);
    const original = checkUint(p.originalLength ?? p.data.length, 32, 'original length');
    if (original < p.data.length) throw new RangeError('original length is shorter than the stored data');
    return this.block(BLOCK.PACKET, [
      this.u32(id, Number(time >> 32n), Number(time & 0xffffffffn), p.data.length, original),
      pad4(p.data), this.options([], p.comments),
    ]);
  }
}

/**
 * Writes one section as a complete PCAPNG file. Packets are stored in the order given.
 * Names and secrets come before the packets, because Wireshark only decrypts packets that follow the secrets.
 */
export function writePcapng(section: CaptureSection): Uint8Array {
  const w = new SectionWriter(section.byteOrder ?? 'little');
  const interfaces = section.interfaces ?? [{}];
  return concat([
    w.section(section),
    ...interfaces.map((i) => w.interface(i)),
    ...(section.names?.length ? [w.names(section.names)] : []),
    ...(section.tlsKeyLog ? [w.secrets(section.tlsKeyLog)] : []),
    ...section.packets.map((p) => w.packet(p, interfaces)),
  ]);
}
