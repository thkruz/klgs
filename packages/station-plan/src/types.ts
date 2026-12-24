export const FORMAT = 'klgs-station-plan/1';

/** Where a number comes from. A null number is always unknown, whatever its basis. */
export type Basis = 'stated' | 'assumed' | 'not-stated';
/** Every signal class. The reader refuses any other, because the checks would pass over it. */
export const SIGNAL_CLASSES = ['IF', 'RF', 'waveguide', '10MHz', 'power', 'ground', 'serial', 'network', 'usb', 'video', 'fiber', 'control', 'air', 'audio'] as const;
export type SignalClass = typeof SIGNAL_CLASSES[number];
export type Direction = 'in' | 'out' | 'bidirectional';
export type Gender = 'male' | 'female';
/** Lower and upper end. */
export type Range = readonly [number, number];

export interface PowerRating {
  /** Average power of all carriers together, W. */
  watts: number | null;
  /** `cw` is continuous. A `peak` rating says nothing about continuous power. A `time-limited` one holds for `seconds`. */
  kind: 'cw' | 'peak' | 'time-limited' | 'not-stated';
  seconds?: number | null;
  basis: Basis;
}

/** On an output: what it can put out. On an input: what it works with. Total of all carriers, dBm. */
export interface LevelRange { min: number | null; max: number | null; nominal: number | null; basis: Basis }

export interface DcRole {
  /** `supplies` is a feed that is switched on. `blocks` takes a DC voltage without harm and stops it, `forbidden` does not take it. */
  role: 'supplies' | 'needs' | 'blocks' | 'forbidden';
  volts: number | null;
  minV: number | null;
  maxV: number | null;
  /** On a supply, the most current it gives. On a port that needs DC, the most it takes. */
  amps?: number | null;
}

/** The mains side of a port. `supplies` is an outlet, `needs` is the supply input of a unit. */
export interface MainsRole {
  role: 'supplies' | 'needs';
  /** On an outlet, the voltage it gives, V AC. Without one, an outlet passes on what the inputs of its unit get. */
  volts: number | null;
  /** On a supply input, the range of voltage that it takes, V AC. */
  minV: number | null;
  maxV: number | null;
  /** On a supply input, the power that the unit takes from it, W. On a unit with outlets, only what it takes for itself. */
  watts?: number | null;
  /** What `watts` is: `typical` in use, or the `maximum` that the maker states. Left out when nobody said. */
  wattsKind?: 'typical' | 'maximum';
}

export interface Port {
  id: string;
  connector: string | null;
  gender: Gender | null;
  signalClass: SignalClass | null;
  /** Further signal classes the port takes. */
  acceptsAlso: SignalClass[];
  direction: Direction | null;
  impedanceOhm: number | null;
  /** What the port can carry. On an output without an internal path, what it puts out. */
  frequencyMHz: Range | null;
  levelDbm: LevelRange | null;
  /** Only on a transceiver: what the port puts out while sending. `levelDbm` is then what it takes. */
  transmitDbm?: LevelRange | null;
  /** The highest input the port survives, dBm. */
  damageDbm: number | null;
  damageBasis: Basis;
  dc: DcRole | null;
  /** Left out on a port that is not for mains power, and then nothing about mains is checked. */
  mains?: MainsRole | null;
  /** `none` neither gives nor needs a reference. Null is not known. */
  ref10MHz: 'supplies' | 'needs' | 'none' | null;
  powerRating: PowerRating | null;
  required: boolean;
  /** More than one link on this port is right, for example at a ground bar. */
  multipleLinks: boolean;
  notes?: unknown;
}

export type SupplyKind = 'dc' | '10MHz';

export interface InternalPath {
  from: string;
  to: string;
  /** Adjustment range. Both ends are equal for a fixed gain, and a loss is negative. */
  gainDb: { min: number; max: number } | null;
  /** The switch position that makes this path. Paths without one always exist. */
  position: string | null;
  /** Set when the path carries only a supply and no signal. */
  carries: SupplyKind[] | null;
  /** What a signal path does with DC, in both directions. Null is not known. */
  dc: 'passes' | 'blocks' | null;
  /** The current of a fuse in a path that carries DC. */
  fuseA?: number | null;
  /** The four output powers stay separate. Only saturation is the most a stage can give. */
  ratedOutputDbm: number | null;
  p1dbDbm: number | null;
  saturationDbm: number | null;
  /** Where `gainDb`, `ratedOutputDbm`, `p1dbDbm` and `saturationDbm` come from. */
  basis: Partial<Record<string, Basis>>;
  notes?: unknown;
}

/** The real product that a model follows. Information only: no check reads it. */
export interface ModeledOn {
  /** `maker` and `product` are null where the model follows a record without a maker. */
  maker: string | null;
  product: string | null;
  /** Title of the data sheet or manual, with the page or table where known. */
  document?: string | null;
  /** What is ours or assumed and not the product's. */
  differs?: string | null;
}

export interface Model {
  modeledOn?: ModeledOn | null;
  /** Id of the product record that the model was filled from. */
  product?: string;
  /** See `KINDS` for the kinds the check knows. */
  kind: string | null;
  ports: Port[];
  paths: InternalPath[];
  loMHz: number | null;
  loOptionsMHz: number[] | null;
  /** Output is LO minus input, so the spectrum is mirrored. */
  inverting: boolean | null;
  /** A translator puts out its input minus this. */
  offsetMHz: number | null;
  notes?: unknown;
}

export interface Settings {
  gainDb?: number | null;
  loMHz?: number | null;
  powerDbm?: number | null;
  /** The frequencies that a source uses out of those it can make. */
  frequencyMHz?: Range | null;
  position?: string | null;
  role?: string | null;
  /** The upper stop of the level control of an amplifier. */
  outputLimitDbm?: number | null;
  /** The output power at which an amplifier switches itself off. */
  tripDbm?: number | null;
  /** False when the level control is off, so that the output limit does not act. */
  levelControl?: boolean | null;
}

export interface Unit {
  id: string;
  model: string;
  settings: Settings;
  /** Where a setting comes from. Without an entry it is not stated. */
  settingsBasis: Partial<Record<string, Basis>>;
  /** Ports this unit needs on top of those its model requires. */
  requiredPorts: string[];
  /** True when the unit, for example a test loop, has to work while the output of the amplifier is off. */
  mustWorkWithAmplifierOff: boolean;
  notes?: unknown;
}

export interface PortRef { unit: string; port: string }

export interface Link {
  id: string;
  from: PortRef;
  to: PortRef;
  signalClass: SignalClass | null;
  /** `direct` means that the two parts are joined without a cable. */
  cable: string | null;
  lengthM: number | null;
  lossDb: number | null;
  lossBasis: Basis;
  /** The link carries signals both ways. Two bidirectional ports always do. */
  bidirectional: boolean;
  /** Connectors on the ends of the cable. */
  connectors: { from: string | null; to: string | null };
  genders: { from: Gender | null; to: Gender | null };
  notes?: unknown;
}

export interface Feed { id: string; kind: string; source: string; consumers: string[]; links: string[] }
/** Two ports that a link must join, in either direction, and why. */
export interface RequiredLink { from: PortRef; to: PortRef; reason: string }
export interface Redundancy { role: string; primary: string; backup: string }

export interface StationPlan {
  format: typeof FORMAT;
  station: string;
  models: Record<string, Model>;
  units: Unit[];
  links: Link[];
  /** Ports known to have no link. `declared` marks those left open on purpose. */
  open: (PortRef & { declared: boolean })[];
  feeds: Feed[];
  redundancy: Redundancy[];
  requiredLinks: RequiredLink[];
  notes?: unknown;
}

export type Severity = 'error' | 'warning' | 'info';
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export interface Finding<Code extends string = string> {
  code: Code;
  severity: Severity;
  units: string[];
  /** `unit:port` */
  ports: string[];
  links: string[];
  values: Record<string, Json>;
}
