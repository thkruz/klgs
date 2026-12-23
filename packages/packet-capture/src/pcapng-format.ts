// PCAPNG as described in draft-ietf-opsawg-pcapng-06. Section numbers in this package refer to that draft.

export const BLOCK = {
  SECTION: 0x0a0d0d0a, INTERFACE: 1, PACKET_OBSOLETE: 2, SIMPLE_PACKET: 3, NAMES: 4, STATISTICS: 5, PACKET: 6, SECRETS: 0x0a,
} as const;
export const BYTE_ORDER_MAGIC = 0x1a2b3c4d;
export const OPT = {
  END: 0, COMMENT: 1, SHB_HARDWARE: 2, SHB_OS: 3, SHB_APPLICATION: 4, IF_NAME: 2, IF_DESCRIPTION: 3, IF_TSRESOL: 9, IF_TSOFFSET: 14,
} as const;
/** Secrets type of a TLS key log, "TLSK". */
export const TLS_KEY_LOG = 0x544c534b;
export const LINK_ETHERNET = 1;

export type ByteOrder = 'little' | 'big';

export interface CaptureInterface {
  name?: string;
  description?: string;
  comments?: string[];
  /** Resolution of the times in the file. Default 'ns'. 'us' drops the digits below a microsecond. */
  resolution?: 'ns' | 'us';
  /** Default 1, Ethernet. */
  linkType?: number;
  /** Longest stored packet, 0 for no limit. The writer records it and does not cut packets. */
  snapLength?: number;
}

export interface CapturePacket {
  /** Nanoseconds since 1970-01-01 UTC. */
  timeNs: bigint;
  data: Uint8Array;
  /** Index into the interfaces. Default 0. */
  interfaceId?: number;
  /** Length on the wire when `data` is only its start. */
  originalLength?: number;
  comments?: string[];
}

export interface NameRecord { ip: string; names: string[] }

export interface CaptureSection {
  byteOrder?: ByteOrder;
  comments?: string[];
  hardware?: string;
  os?: string;
  application?: string;
  /** Default one Ethernet interface with nanosecond times. */
  interfaces?: CaptureInterface[];
  names?: NameRecord[];
  /** Text of a TLS key log (SSLKEYLOGFILE format). */
  tlsKeyLog?: string;
  packets: CapturePacket[];
}

export interface ReadInterface {
  name?: string;
  description?: string;
  comments: string[];
  linkType: number;
  snapLength: number;
  /** The if_tsresol byte: 9 is nanoseconds, 6 is microseconds, the top bit selects powers of two. */
  timeResolution: number;
  timeOffsetS: bigint;
}

export interface ReadPacket {
  /** Nanoseconds since 1970-01-01 UTC, or null for a Simple Packet Block, which has no time. */
  timeNs: bigint | null;
  data: Uint8Array;
  interfaceId: number;
  originalLength: number;
  comments: string[];
}

export interface ReadSection {
  byteOrder: ByteOrder;
  comments: string[];
  hardware?: string;
  os?: string;
  application?: string;
  interfaces: ReadInterface[];
  names: NameRecord[];
  /** All TLS key logs of the section joined, empty when there are none. */
  tlsKeyLog: string;
  packets: ReadPacket[];
  /** Comments on name, secrets and statistics blocks. */
  otherComments: { blockType: number; comment: string }[];
  /** Types of the blocks that were skipped, in file order. */
  skippedBlocks: number[];
}
