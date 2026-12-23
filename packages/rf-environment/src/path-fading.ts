/**
 * Scintillation fading per path: the slow random change in amplitude of the signal between one station and one source.
 * The size of the fade is rftk's (ITU-R P.618 section 2.4.1). How fast it moves is an authored first-order model.
 */
import type { EquipmentContext } from '@klgs/equipment';
import { SPEED_OF_LIGHT_M_PER_S, scintillationFadeP618 } from 'rftk';

const METHOD_MIN_FREQUENCY_HZ = 4e9;
const METHOD_MIN_ELEVATION_DEG = 5;
const METHOD_MAX_ELEVATION_DEG = 90;
/** A path not stepped for longer than this many time constants is forgotten. */
const FORGET_AFTER_TAUS = 10;
/** For what does not depend on the antenna. */
const ANY_ANTENNA: FadingAntenna = { diameterM: 1, efficiency: 0.5 };
/** Authored default for the wet term of refractivity at the site, N-units. A host should pass its own site's value. */
const DEFAULT_N_WET = 50;
/** Authored default for the wind that carries the turbulence across the path, m/s. */
const DEFAULT_WIND_SPEED_M_S = 10;

/** The dish that averages the turbulence: physical diameter in m, aperture efficiency above 0 to 1. A `DishConfig` fits. */
export type FadingAntenna = Readonly<{ diameterM: number; efficiency: number }>;

export interface PathFadingConfig {
  /** Names this station's random stream, so two stations in one session fade independently. */
  stationId: string;
  /** The dish of a call that names none. Leave it out at a station with several dishes, and every call must name its own. */
  antenna?: FadingAntenna;
  /** Median wet term of surface refractivity at the site, N-units. Default 50. */
  nWet?: number;
  /** Wind speed across the path, m/s. Default 10. */
  windSpeedMS?: number;
  /** Authored multiplier on the fade in dB. Default 1. */
  scale?: number;
}

export interface FadingPath {
  /** Unit Gaussian state of the path. */
  value: number;
  /** `clock.runMs()` of the last step. */
  atMs: number;
  /** Frequency whose wavelength sets the rate: the first carrier seen on the path. */
  referenceHz: number;
  /** Time constant used in the last step, s. */
  tauS: number;
}

export type PathFadingSaved = Record<string, FadingPath>;

/**
 * One unit Gaussian per source, stepped exactly: it keeps `exp(-dt/tau)` of itself over `dt`, so its statistics do not
 * depend on the step size. `tau = sqrt(wavelength * L) / windSpeed`, with L the effective turbulent path length that
 * rftk returns for the elevation.
 *
 * The fade of a carrier is `scale * sigma * value` dB, positive weaker, with `sigma` rftk's standard deviation at the
 * carrier's own frequency, so all carriers of a source move together. So do two dishes of one station: they look through
 * the same air, and the larger one averages more of it out. Outside the method's range:
 * - below 5 degrees elevation, the value at 5 degrees;
 * - below 4 GHz, the 4 GHz value times `(f / 4 GHz)^(7/12)`, the method's own frequency law, with the antenna averaging
 *   evaluated at 4 GHz;
 * - above 55 GHz it throws rftk's domain error.
 *
 * Inside the range, the method averages the fading out completely for a large dish at a high enough frequency (its
 * `x >= 7`). The fade is then 0 dB.
 *
 * The draws come from the station's named stream. The host saves and restores the streams and the clock.
 */
export class PathFading {
  private readonly paths = new Map<string, FadingPath>();

  constructor(
    private readonly ctx: EquipmentContext,
    readonly config: Readonly<PathFadingConfig>,
    saved?: PathFadingSaved,
  ) {
    const { windSpeedMS = DEFAULT_WIND_SPEED_M_S, scale = 1 } = config;
    if (!(windSpeedMS > 0) || !(scale >= 0)) throw new RangeError('path fading needs a wind speed above 0 and a scale of 0 or more');
    // rftk checks nWet and the antenna here, so a bad config fails at construction and not during a step.
    this.scintillation(METHOD_MIN_FREQUENCY_HZ, METHOD_MIN_ELEVATION_DEG, config.antenna ?? ANY_ANTENNA);
    if (saved) this.restore(saved);
  }

  /** Standard deviation of the fade on a path, dB, with `scale` applied. */
  sigmaDb(frequencyHz: number, elevationDeg: number, antenna = this.config.antenna): number {
    if (!antenna) throw new RangeError('path fading needs the dish, in its config or in the call');
    const lowFrequencyFactor = frequencyHz < METHOD_MIN_FREQUENCY_HZ ? (frequencyHz / METHOD_MIN_FREQUENCY_HZ) ** (7 / 12) : 1;
    const { sigmaDb } = this.scintillation(Math.max(METHOD_MIN_FREQUENCY_HZ, frequencyHz), elevationDeg, antenna);
    return (this.config.scale ?? 1) * sigmaDb * lowFrequencyFactor;
  }

  /** Brings the path up to the clock and returns the fade at this frequency, dB. */
  step(sourceId: string, frequencyHz: number, elevationDeg: number, antenna?: FadingAntenna): number {
    const sigmaDb = this.sigmaDb(frequencyHz, elevationDeg, antenna);
    const now = this.ctx.clock.runMs();
    let path = this.paths.get(sourceId);
    if (path && this.forgotten(path, now)) path = undefined;
    const referenceHz = path?.referenceHz ?? frequencyHz;
    const tauS = this.tauS(referenceHz, elevationDeg);
    if (!path) {
      path = { value: this.draw(), atMs: now, referenceHz, tauS };
      this.paths.set(sourceId, path);
    } else {
      const steps = (now - path.atMs) / 1000 / tauS;
      // No time passed, no draw: a second carrier or the uplink in the same step sees the same state.
      if (steps > 0) path.value = Math.exp(-steps) * path.value + Math.sqrt(-Math.expm1(-2 * steps)) * this.draw();
      path.atMs = now;
      path.tauS = tauS;
    }
    return sigmaDb * path.value;
  }

  /** The fade at this frequency as of the last step, dB; undefined for a path with no state. Changes nothing. */
  fadeDb(sourceId: string, frequencyHz: number, elevationDeg: number, antenna?: FadingAntenna): number | undefined {
    const path = this.paths.get(sourceId);
    if (!path || this.forgotten(path, this.ctx.clock.runMs())) return undefined;
    return this.sigmaDb(frequencyHz, elevationDeg, antenna) * path.value;
  }

  /** Drops paths not stepped for longer than ten time constants. */
  prune(): void {
    const now = this.ctx.clock.runMs();
    for (const [sourceId, path] of this.paths) if (this.forgotten(path, now)) this.paths.delete(sourceId);
  }

  snapshot(): PathFadingSaved {
    return Object.fromEntries([...this.paths].map(([sourceId, path]) => [sourceId, { ...path }]));
  }

  restore(saved: PathFadingSaved): void {
    this.paths.clear();
    for (const [sourceId, path] of Object.entries(saved)) this.paths.set(sourceId, { ...path });
  }

  private forgotten(path: FadingPath, now: number): boolean {
    return now - path.atMs > FORGET_AFTER_TAUS * path.tauS * 1000;
  }

  private draw(): number {
    return this.ctx.random(`path-fading:${this.config.stationId}`).gaussian();
  }

  private tauS(referenceHz: number, elevationDeg: number): number {
    // The path length depends on elevation only; any frequency in range and any antenna give it.
    const { effectivePathLengthM } = this.scintillation(METHOD_MIN_FREQUENCY_HZ, elevationDeg, ANY_ANTENNA);
    return Math.sqrt((SPEED_OF_LIGHT_M_PER_S / referenceHz) * effectivePathLengthM) / (this.config.windSpeedMS ?? DEFAULT_WIND_SPEED_M_S);
  }

  private scintillation(frequencyHz: number, elevationDeg: number, antenna: FadingAntenna) {
    const { nWet = DEFAULT_N_WET } = this.config;
    return scintillationFadeP618({
      frequencyGHz: frequencyHz / 1e9,
      elevationDeg: Math.min(METHOD_MAX_ELEVATION_DEG, Math.max(METHOD_MIN_ELEVATION_DEG, elevationDeg)),
      antennaDiameterM: antenna.diameterM,
      antennaEfficiency: antenna.efficiency,
      nWet,
      // Required by rftk; the standard deviation does not depend on it.
      percent: 50,
    });
  }
}
