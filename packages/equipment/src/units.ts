import type { SignalOrigin } from './signal-origin';

/** A number that cannot be passed where a different unit is expected. */
type Distinct<T, Name> = T & { __TYPE__: Name };

export type Hertz = Distinct<number, 'Hertz'>;
export type MHz = Distinct<number, 'MHz'>;
export type dB = Distinct<number, 'dB'>;
export type dBm = Distinct<number, 'dBm'>;
export type dBi = Distinct<number, 'dBi'>;
export type RfFrequency = Distinct<Hertz, 'RfFrequency'>;
export type IfFrequency = Distinct<Hertz, 'IfFrequency'>;

export type ModulationType = 'BPSK' | 'QPSK' | '8QAM' | '16QAM' | 'null';
export type FECType = '1/2' | '2/3' | '3/4' | '5/6' | '7/8' | 'null';

/** What every stage of the chain needs to know about one carrier. */
export interface BaseCarrier {
  signalId: string;
  /** Carrier power at the output of the last stage it passed, dBm. */
  power: dBm;
  bandwidth: Hertz;
  /** Transmitted bandwidth, kept when a filter clips `bandwidth`. Undefined means never clipped. */
  occupiedBandwidth?: Hertz;
  modulation: ModulationType;
  fec: FECType;
  polarization: null | 'H' | 'V' | 'LHCP' | 'RHCP';
  /** Orientation of the transmitting antenna, degrees from 0. */
  rotation?: number;
  isDegraded: boolean;
  /**
   * Cross-polar discrimination that rain on the path to this antenna leaves the carrier, dB: its wanted over its
   * opposite polarization. Set by whoever charged the path loss. Undefined means no rain.
   */
  rainXpdDb?: number;
  /** Phase noise plateau collected from the oscillators passed, dBc/Hz. Undefined means clean. */
  phaseNoiseDbcHz?: number;
  /** Carrier to noise density the carrier already had when it left the satellite, dB-Hz. Undefined means no noise added upstream. */
  upstreamCn0DbHz?: number;
  /** An intermodulation product or regrowth shoulder, not a carrier. */
  isDistortion?: boolean;
  /** Power a notch removed from this carrier, dB. */
  notchLossDb?: number;
  /** The last stage the carrier passed. */
  origin: SignalOrigin;
  /** A converter's LO sat above the signal an odd number of times, so the spectrum is mirrored. */
  isSpectrumInverted?: boolean;
}

export interface RfCarrier extends BaseCarrier {
  frequency: RfFrequency;
}

export interface IfCarrier extends BaseCarrier {
  frequency: IfFrequency;
}
