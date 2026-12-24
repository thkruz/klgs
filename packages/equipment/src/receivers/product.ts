/** Where a value comes from. The same words as in a station plan. */
export type Basis = 'stated' | 'assumed' | 'not-stated';

export const FORMAT = 'klgs-hardware/1';

/** A public document that a value was read from. */
export interface Source {
  title: string;
  url: string;
  /** Edition of the document, or commit of the code. */
  revision?: string;
  /** The day it was read, as 2026-12-23. */
  read: string;
}

/** `stated` needs a public document in `sources` or `document`. `assumed` says in the note why. `not-stated` has no value. */
export interface Origin {
  basis: Basis;
  /** Key in the product's `sources`. */
  source?: string;
  note?: string;
}
export interface Fact<T> extends Origin { value: T | null }

export interface HzRange { min: number; max: number }

export interface UsbId {
  /** Four hexadecimal digits in lower case. */
  vendorId: string;
  productId: string;
}
export interface UsbNames { manufacturer: string; product: string }

/** How a radio reaches a frequency. Software may support one of its ways and not another. */
export type TuningWay = 'tuner' | 'upconverter' | 'direct-sampling';
export interface TuningRange extends Origin { minHz: number; maxHz: number; by: TuningWay }

/** Even steps from `minDb` to `maxDb`, or the list of all settings. */
export type GainStageSpec = { name: string } & ({ minDb: number; maxDb: number; stepDb: number } | { stepsDb: number[] });

export interface RadioSpec {
  receiveChannels: Fact<number>;
  transmits: Fact<boolean>;
  tuning: TuningRange[];
  sampleRatesHz: Fact<HzRange[]>;
  /** The highest rate that is said to work without losing samples. */
  usableRateHz: Fact<number>;
  resolutionBits: Fact<number>;
  /** Format of the samples over USB. */
  sampleFormat: Fact<'cs8' | 'cu8'>;
  gainStages: Fact<GainStageSpec[]>;
  basebandFiltersHz: Fact<number[]>;
  tuner: Fact<string>;
  /** Largest error of the built-in clock when new. */
  clockErrorPpm: Fact<number>;
}

export const CATEGORIES = [
  'sdr', 'amplifier', 'analyzer', 'antenna', 'antenna-control', 'attenuator', 'computer', 'controller', 'converter', 'coupler', 'diplexer',
  'display', 'encryptor', 'filter', 'furniture', 'gain-control', 'load', 'modem', 'network', 'peripheral', 'power', 'reference', 'splitter',
  'switch', 'telephone',
] as const;
export type Category = typeof CATEGORIES[number];

/** A product as anybody can buy it. What was measured on one piece of it does not belong here. */
export interface Product {
  format: typeof FORMAT;
  id: string;
  name: string;
  maker: string | null;
  category: Category;
  /** Stands for every product with its USB IDs that does not name itself. */
  generic?: boolean;
  sources: Record<string, Source>;
  /** Documents that are named without a public address, so they are not in `sources`. */
  document?: string;
  usb: {
    ids: UsbId[];
    source: string;
    /** The names by which software tells it from others with the same IDs. Null when it cannot be told. */
    names: Fact<UsbNames> | null;
  } | null;
  radio: RadioSpec | null;
  antennaPower: Fact<{ volts: number; maxMilliamps: number }>;
  supplyMilliamps: Fact<{ min: number; max: number }>;
  /** Where the connections come from. Empty when no source describes them. */
  modelSources: string[];
  /** Its connections, in the format of a model in a station plan. `stationModel` of `@klgs/station-plan` reads it. */
  model: { kind?: string; ports: unknown[]; paths: unknown[]; loMHz?: number; inverting?: boolean; offsetMHz?: number; notes?: unknown };
}
