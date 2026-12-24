export const FORMAT = 'klgs-station-plan/1';

/** Where a number comes from. A null number is always unknown, whatever its basis. */
export type Basis = 'stated' | 'assumed' | 'not-stated';
export type SignalClass = string;
export type Direction = 'in' | 'out' | 'bidirectional';
export type Gender = 'male' | 'female';
/** Lower and upper end. */
export type Range = readonly [number, number];

export interface PowerRating {
  /** Average power of all carriers together, W. */
  watts: number | null;
  /** `cw` is continuous. A `peak` rating says nothing about continuous power. */
  kind: 'cw' | 'peak' | 'not-stated';
  basis: Basis;
}

/** On an output: what it can put out. On an input: what it works with. Total of all carriers, dBm. */
export interface LevelRange { min: number | null; max: number | null; nominal: number | null; basis: Basis }

export interface DcRole {
  /** `blocks` takes a DC voltage without harm, `forbidden` does not. */
  role: 'supplies' | 'needs' | 'blocks' | 'forbidden';
  volts: number | null;
  minV: number | null;
  maxV: number | null;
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
  /** The highest input the port survives, dBm. */
  damageDbm: number | null;
  damageBasis: Basis;
  dc: DcRole | null;
  ref10MHz: 'supplies' | 'needs' | null;
  powerRating: PowerRating | null;
  required: boolean;
  /** More than one link on this port is right, for example at a ground bar. */
  multipleLinks: boolean;
}

export interface InternalPath {
  from: string;
  to: string;
  /** Adjustment range. Both ends are equal for a fixed gain, and a loss is negative. */
  gainDb: { min: number; max: number } | null;
  /** The switch position that makes this path. Paths without one always exist. */
  position: string | null;
  /** Set when the path carries only a supply: `10MHz`, `dc`. */
  carries: string[] | null;
  /** The four output powers stay separate. Only saturation is the most a stage can give. */
  ratedOutputDbm: number | null;
  p1dbDbm: number | null;
  saturationDbm: number | null;
  basis: Record<string, Basis>;
}

export interface Model {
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
}

export type Settings = Record<string, string | number | boolean | null>;

export interface Unit {
  id: string;
  model: string;
  /** The check reads gainDb, loMHz, powerDbm, position, role, outputLimitDbm and tripDbm. */
  settings: Settings;
  /** Ports this unit needs on top of those its model requires. */
  requiredPorts: string[];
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
  bidirectional: boolean;
  /** Connectors on the ends of the cable. */
  connectors: { from: string | null; to: string | null };
  genders: { from: Gender | null; to: Gender | null };
}

export interface Feed { id: string; kind: string; source: string; consumers: string[]; links: string[] }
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
