/** The model kinds that the check treats in a special way. Any other kind is an active unit without conversion. */
export const KINDS = {
  /** Without gain, so an unknown loss still gives an upper limit for the level. */
  passive: ['pad', 'waveguide', 'filter', 'switch', 'transfer-switch', 'coupler', 'splitter', 'combiner', 'diplexer', 'load', 'antenna-feed'],
  upconverter: ['upconverter'],
  downconverter: ['downconverter', 'lnb'],
  translator: ['translator'],
  amplifier: ['high-power-amplifier'],
  modem: ['modem'],
  feed: ['antenna-feed'],
} as const satisfies Record<string, readonly string[]>;

export function isKind(kind: string | null, group: keyof typeof KINDS): boolean {
  return kind !== null && (KINDS[group] as readonly string[]).includes(kind);
}
