// Checksums of section 4.2. Type 0 (modular) and type 15 (null) are available.

export const ChecksumType = { modular: 0, null: 15 } as const;

export const checksumAvailable = (type: number): boolean => type === ChecksumType.modular || type === ChecksumType.null;

/**
 * Adds a segment that starts at `offset` to a running modular checksum (4.2.5). Segments may be added
 * in any order; each octet of the file must be added exactly once. Start with 0.
 */
export function modularAdd(sum: number, offset: number, data: Uint8Array): number {
  for (let i = 0; i < data.length; i++) sum = (sum + data[i]! * 2 ** (8 * (3 - ((offset + i) % 4)))) % 0x100000000;
  return sum;
}

/** The checksum of a whole file. */
export function fileChecksum(type: number, data: Uint8Array): number {
  return type === ChecksumType.null ? 0 : modularAdd(0, 0, data);
}
