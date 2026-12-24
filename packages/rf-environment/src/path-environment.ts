/**
 * The paths of one site. Its antennas share it. Once per step it turns what sources radiate toward the site into what an
 * isotropic antenna there receives, and it gives the same path losses to the noise model and to the uplink.
 */
import type { AntennaArrival, AntennaNoiseInput, Direction, EquipmentContext, RfCarrier } from '@klgs/equipment';
import { type PathGeometry, type PathLoss, type PathModel, pathLoss, rainLossDb, rainTiltDeg, rainXpdDb } from './path';
import { type FadingAntenna, PathFading, type PathFadingConfig, type PathFadingSaved } from './path-fading';

export interface PathEnvironmentConfig extends PathModel {
  /** Scintillation fading per path. Without it nothing fades and no random number is drawn. */
  fading?: PathFadingConfig;
}

export interface PathSource extends PathGeometry {
  id: string;
  /** Received frequency over emitted. 1 is none, or already applied by the host. */
  dopplerFactor: number;
  /** `power` is EIRP toward the site, dBm. `frequency` is as emitted. */
  carriers: readonly RfCarrier[];
}

export interface PathArrival extends Omit<AntennaArrival, 'offAxisDeg'> {
  sourceId: string;
  /** The host turns this into `offAxisDeg`, with `Pedestal.separationDeg`. */
  direction: Direction;
  loss: PathLoss;
  /** Scintillation fade taken off `carrier.power`, dB, negative is stronger. Only on space paths with fading on. */
  fadeDb?: number;
}

export interface PathEnvironmentInput {
  /** The dish at the station, for fading. Without it, the one in the fading config. */
  antenna?: FadingAntenna;
  rainRateMmH: number;
  sources: readonly PathSource[];
}

export interface UplinkTarget extends Omit<PathSource, 'carriers' | 'kind'> {
  /** The dish at the station, for fading. Without it, the one in the fading config. */
  antenna?: FadingAntenna;
  /** Station feed frame to satellite port frame, degrees. */
  rotationShiftDeg?: number;
  /** `Antenna.pointingLossDb` toward this target. */
  pointingLossDb: (frequencyHz: number) => number;
}

export interface PathEnvironmentSaved {
  rainRateMmH: number;
  /** Only with fading on. */
  fading?: PathFadingSaved;
}

export class PathEnvironment {
  /** What each source above the horizon, and each surface source, delivered in the last step. */
  arrivals: readonly PathArrival[] = [];
  private rainRateMmH = 0;
  private readonly fading?: PathFading;

  constructor(
    ctx: EquipmentContext,
    readonly config: Readonly<PathEnvironmentConfig>,
    saved?: PathEnvironmentSaved,
  ) {
    if (config.fading) this.fading = new PathFading(ctx, config.fading);
    if (saved) this.restore(saved);
  }

  /** Once per step, or once per step and dish at a station where each dish has its own sources. */
  update({ rainRateMmH, sources, antenna }: PathEnvironmentInput): void {
    this.rainRateMmH = rainRateMmH;
    this.fading?.prune();
    this.arrivals = sources
      .filter((source) => source.kind === 'surface' || source.direction.elDeg > 0)
      .flatMap((source) =>
        source.carriers.map((carrier) => {
          const tiltDeg = rainTiltDeg(carrier.polarization, carrier.rotation), loss = this.pathLoss(source, carrier.frequency, tiltDeg);
          const xpdDb = source.kind === 'space' ? this.rainXpdDb(carrier.frequency, source.direction.elDeg, tiltDeg) : undefined;
          const fadeDb = source.kind === 'space' ? this.fading?.step(source.id, carrier.frequency, source.direction.elDeg, antenna) : undefined;
          return {
            sourceId: source.id,
            direction: { ...source.direction },
            loss,
            ...(fadeDb === undefined ? {} : { fadeDb }),
            carrier: {
              ...carrier,
              frequency: (carrier.frequency * source.dopplerFactor) as RfCarrier['frequency'],
              power: (carrier.power - loss.totalDb - (fadeDb ?? 0)) as RfCarrier['power'],
              ...(xpdDb === undefined ? {} : { rainXpdDb: xpdDb }),
            },
          };
        }),
      );
  }

  /** Loss at the current rain rate, for narrowing, readouts and planning. Changes nothing. */
  pathLoss(path: Omit<PathSource, 'carriers'>, frequencyHz: number, tiltDeg?: number): PathLoss {
    return pathLoss(this.config, path, frequencyHz, this.rainRateMmH, tiltDeg);
  }

  /** Cross-polar discrimination that the current rain leaves a carrier on a path at this elevation, dB. Undefined without rain. */
  rainXpdDb(frequencyHz: number, elevationDeg: number, tiltDeg: number): number | undefined {
    const el = Math.max(this.config.minElevationDeg, elevationDeg);
    return rainXpdDb({ frequencyHz, elevationDeg: el, tiltDeg, rainAttenuationDb: (hz) => rainLossDb(this.config, hz, el, this.rainRateMmH, tiltDeg) });
  }

  /**
   * The fade on the path to a source at this frequency as of the last step or uplink, dB, for displays. Undefined with
   * fading off or before the path has been stepped. Changes nothing.
   */
  fadeDb(sourceId: string, frequencyHz: number, elevationDeg: number, antenna?: FadingAntenna): number | undefined {
    return this.fading?.fadeDb(sourceId, frequencyHz, elevationDeg, antenna);
  }

  /** The elevation, and gas and rain along boresight, for `Antenna.systemNoise`. The host adds `receiverK` and `aggregateK`. */
  noiseInput(boresight: Direction, frequencyHz: number, tiltDeg?: number): AntennaNoiseInput {
    // A dish can swing past the zenith. It then looks at the sky on the other side, and the loss models end at 90 degrees.
    const elDeg = boresight.elDeg > 90 ? 180 - boresight.elDeg : boresight.elDeg;
    const elevationDeg = Math.max(this.config.minElevationDeg, elDeg);
    return {
      frequencyHz,
      elevationDeg: elDeg,
      gasAttenuationDb: this.config.gasLossDb(frequencyHz, elevationDeg),
      rainAttenuationDb: rainLossDb(this.config, frequencyHz, elevationDeg, this.rainRateMmH, tiltDeg),
      carrierRainAttenuationDb: rainLossDb(this.config, frequencyHz, elDeg, this.rainRateMmH, tiltDeg),
    };
  }

  /**
   * `Antenna.txOutputs` to what an isotropic antenna at the target receives, on the target's own path. Nothing reaches a
   * target at or below the horizon.
   */
  uplink(txOutputs: readonly RfCarrier[], target: UplinkTarget): RfCarrier[] {
    if (!(target.direction.elDeg > 0)) return [];
    const path = { ...target, kind: 'space' as const };
    const shift = target.rotationShiftDeg;
    return txOutputs.map((carrier) => {
      const loss = this.pathLoss(path, carrier.frequency, rainTiltDeg(carrier.polarization, carrier.rotation));
      const fadeDb = this.fading?.step(target.id, carrier.frequency, target.direction.elDeg, target.antenna) ?? 0;
      return {
        ...carrier,
        frequency: (carrier.frequency * target.dopplerFactor) as RfCarrier['frequency'],
        power: (carrier.power - loss.totalDb - fadeDb - target.pointingLossDb(carrier.frequency)) as RfCarrier['power'],
        ...(carrier.rotation !== undefined && Number.isFinite(shift) ? { rotation: carrier.rotation - (shift as number) } : {}),
      };
    });
  }

  snapshot(): PathEnvironmentSaved {
    return { rainRateMmH: this.rainRateMmH, ...(this.fading ? { fading: this.fading.snapshot() } : {}) };
  }

  restore(saved: PathEnvironmentSaved): void {
    this.rainRateMmH = saved.rainRateMmH;
    this.fading?.restore(saved.fading ?? {});
  }
}
