/** The model kinds that the check knows. It reports any other kind, because it cannot tell what such a unit does to a signal. */
export const KINDS = {
  /** Without gain, so an unknown loss still gives an upper limit for the level. */
  passive: ['pad', 'waveguide', 'filter', 'switch', 'transfer-switch', 'coupler', 'splitter', 'combiner', 'diplexer', 'bias-tee', 'load', 'antenna-feed', 'swr-meter', 'duplexer', 'fuse'],
  upconverter: ['upconverter', 'block-upconverter'],
  downconverter: ['downconverter', 'lnb'],
  translator: ['translator'],
  /** A block upconverter has its power amplifier built in, so it is in both groups. */
  amplifier: ['high-power-amplifier', 'block-upconverter'],
  modem: ['modem'],
  /** Sends and receives on its antenna port. */
  transceiver: ['transceiver'],
  /** An antenna analyzer. Transmit power must never reach it. */
  analyzer: ['antenna-analyzer'],
  feed: ['antenna-feed'],
  /** Active units that leave the frequency as it is and need no rule of their own. */
  other: ['agc', 'line-amplifier', 'low-noise-amplifier', 'active-splitter', 'receiver', 'spectrum-analyzer', 'reference', 'reference-source', 'reference-switch', 'antenna', 'fiber-converter', 'dc-supply', 'battery', 'ups'],
} as const satisfies Record<string, readonly string[]>;

export const isKnownKind = (kind: string): boolean => Object.values(KINDS).some((kinds) => (kinds as readonly string[]).includes(kind));

export function isKind(kind: string | null, group: keyof typeof KINDS): boolean {
  return kind !== null && (KINDS[group] as readonly string[]).includes(kind);
}
