// Stand-in for rftk, which owns RF math but is not on npm yet. The functions carry rftk's names and parameters, so this
// file goes away by importing them from 'rftk' instead. Keep every RF formula of this package in here, and add no others.
import { Antenna, BOLTZMANN_DBW_PER_K_HZ, calculateFspl, wattsToDbw as ootkWattsToDbw } from 'ootk';

/** Peak gain of a circular aperture. */
export const apertureGainDbi = (p: { diameterM: number; frequencyHz: number; efficiency: number }): number =>
  Antenna.fromDishDiameter(p.diameterM, p.frequencyHz, p.efficiency).gain;

export const halfPowerBeamwidthDeg = (p: { diameterM: number; frequencyHz: number }): number =>
  Antenna.fromDishDiameter(p.diameterM, p.frequencyHz).beamwidth!;

/** Loss from pointing a dish `pointingErrorDeg` away, dB, positive: the main lobe, then a floor of -10 dBi. */
export const dishPointingLossDb = (p: { peakGainDbi: number; pointingErrorDeg: number; beamwidthDeg: number }): number =>
  -new Antenna({ gain: p.peakGainDbi as never, beamwidth: p.beamwidthDeg }).getOffAxisLoss(p.pointingErrorDeg);

export const freeSpacePathLossDb = (p: { distanceM: number; frequencyHz: number }): number =>
  calculateFspl(p.distanceM / 1000, p.frequencyHz as never);

export const wattsToDbw = (watts: number): number => ootkWattsToDbw(watts as never);

export const carrierToNoiseDensityDbHz = (p: { carrierDbw: number; systemTemperatureK: number }): number =>
  p.carrierDbw - BOLTZMANN_DBW_PER_K_HZ - 10 * Math.log10(p.systemTemperatureK);

export const ebN0Db = (p: { cn0DbHz: number; bitRateBps: number }): number => p.cn0DbHz - 10 * Math.log10(p.bitRateBps);

/** Gain of a wide-beam element with a cos^n power pattern through -3 dB at half of `beamwidthDeg`, never under the floor. Not in rftk. */
export function cosinePatternGainDbi(p: { peakGainDbi: number; offAxisDeg: number; beamwidthDeg: number; floorGainDbi: number }): number {
  const cos = Math.cos((p.offAxisDeg * Math.PI) / 180);
  if (cos <= 0) return p.floorGainDbi;
  const n = Math.log(0.5) / Math.log(Math.cos((p.beamwidthDeg * Math.PI) / 360));
  return Math.max(p.floorGainDbi, p.peakGainDbi + 10 * n * Math.log10(cos));
}
