import { dishMainLobeGainDbi } from 'rftk';
import type { DishConfig } from './antenna-config';
import { beamwidthDeg, patternGainDbi, peakGainDbi } from './dish';

/** What `Antenna` needs to know about the gain in each direction. A host can give its own, for example for a scanned array. */
export interface AntennaPattern {
  /** Boresight gain at the aperture, ahead of the feed loss, dBi. */
  peakGainDbi(frequencyHz: number): number;
  /** Full width of the beam at 3 dB below the peak, degrees. */
  beamwidthDeg(frequencyHz: number): number;
  gainDbi(offAxisDeg: number, frequencyHz: number): number;
  /**
   * The pattern to sum the ground noise from, dBi. Default: `gainDbi`. Give one when `gainDbi` is a mask, such as a flat
   * sidelobe floor: a mask adds up to more power than an antenna can have, and most of that would see the ground. It
   * must not change with time.
   */
  groundNoiseGainDbi?(offAxisDeg: number, frequencyHz: number): number;
}

export const dishPattern = (config: Readonly<DishConfig>): AntennaPattern => ({
  peakGainDbi: (f) => peakGainDbi(config, f),
  beamwidthDeg: (f) => beamwidthDeg(config, f),
  gainDbi: (offAxisDeg, f) => patternGainDbi(config, offAxisDeg, f),
});

/** An antenna made of wires or patches (Yagi, helix, GPS patch), known by its data sheet. */
export interface WirePatternConfig {
  gainDbi: number;
  beamwidthDeg: number;
  /** Boresight gain less the gain behind, dB. */
  frontToBackDb: number;
}

/** A parabolic main lobe down to the front-to-back level, the same at every frequency. */
export const wirePattern = (config: Readonly<WirePatternConfig>): AntennaPattern => ({
  peakGainDbi: () => config.gainDbi,
  beamwidthDeg: () => config.beamwidthDeg,
  gainDbi: (offAxisDeg) =>
    Math.max(
      dishMainLobeGainDbi({ peakGainDbi: config.gainDbi, offAxisDeg: Math.abs(offAxisDeg), beamwidthDeg: config.beamwidthDeg }),
      config.gainDbi - config.frontToBackDb,
    ),
});
