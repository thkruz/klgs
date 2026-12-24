/** Physical and RF description of a reflector antenna. Frequencies in Hz. */
export interface DishConfig {
  name: string;
  diameterM: number;
  /** Illumination and spillover efficiency only, 0 to 1. Surface error and blockage are applied separately. */
  efficiency: number;
  minRxHz: number;
  maxRxHz: number;
  minTxHz: number;
  maxTxHz: number;
  /** Feed loss, dB. Used when `feedLossModel` is absent. */
  feedLossDb: number;
  /** Feed loss against frequency: a + b sqrt(f/1 GHz) + c (f/1 GHz), dB. b and c are not negative. */
  feedLossModel?: { a: number; b: number; c: number };
  /** Reflector surface RMS error, m. */
  surfaceRmsM?: number;
  /** Aperture area blocked by the subreflector or feed and struts, 0 to 0.3. */
  blockageFraction?: number;
  /** Cross-polarization discrimination, dB (default 30). */
  xpdDb?: number;
  /** Default 'linear'. */
  polType?: 'linear' | 'circular';
  /** Loss of the opposite hand on a circular feed, dB. Defaults to `xpdDb`. */
  circularCrossPolLossDb?: number;
  /** Beamwidth constant k in k * wavelength / diameter, degrees (default 70). */
  kBeamDeg?: number;
  /** Sidelobe envelope. Default: ITU-R S.580-6 above 50 wavelengths across, else S.465-6. */
  patternModel?: 'S580' | 'S465';
  /** RMS servo pointing jitter, degrees. */
  pointingSigmaDeg?: number;
  /**
   * Ground noise picked up through spillover and sidelobes with the dish at the zenith, K (default 5). The noise model
   * adds what the pattern picks up below that when the host passes the elevation.
   */
  spilloverK?: number;
  /** Physical temperature of the feed, K (default 290). */
  feedPhysicalK?: number;
  /** LNA noise figure, dB, used when the host gives no receiver noise temperature (default 1). */
  lnaNoiseFigureDb?: number;
}

/**
 * A 3.7 m S-band dish for tracking low orbit satellites. A value with no source named is assumed, a typical figure for
 * this class and not taken from a datasheet of a particular product.
 */
export const S_BAND_LEO_3M7: Readonly<DishConfig> = Object.freeze({
  name: '3.7 m S-band LEO',
  diameterM: 3.7,
  // About 0.55 overall, once blockage and surface error are taken off
  efficiency: 0.615,
  minRxHz: 2200e6,
  maxRxHz: 2290e6,
  minTxHz: 2025e6,
  maxTxHz: 2110e6,
  feedLossDb: 0.5,
  surfaceRmsM: 0.001,
  blockageFraction: 0.05,
  xpdDb: 25,
  polType: 'circular',
  kBeamDeg: 70,
  pointingSigmaDeg: 0.05,
  spilloverK: 5,
  feedPhysicalK: 290,
  // Talent Microwave TLLA2.2G2.3G-46-6 data sheet, p. 1: 0.6 dB nominal, 2.2 to 2.3 GHz.
  lnaNoiseFigureDb: 0.6,
});
