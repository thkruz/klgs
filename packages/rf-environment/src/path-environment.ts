/**
 * The paths of one site. Its antennas share it. Once per step it turns what sources radiate toward the site into what an
 * isotropic antenna there receives, and it gives the same path losses to the noise model and to the uplink.
 */
import type { AntennaArrival, AntennaNoiseInput, Direction, EquipmentContext, RfCarrier } from '@klgs/equipment';
import { type PathGeometry, type PathLoss, type PathModel, pathLoss, rainLossDb, rainTiltDeg } from './path';

export type PathEnvironmentConfig = PathModel;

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
}

export interface PathEnvironmentInput {
  rainRateMmH: number;
  sources: readonly PathSource[];
}

export interface UplinkTarget extends Omit<PathSource, 'carriers' | 'kind'> {
  /** Station feed frame to satellite port frame, degrees. */
  rotationShiftDeg?: number;
  /** `Antenna.pointingLossDb` toward this target. */
  pointingLossDb: (frequencyHz: number) => number;
}

export interface PathEnvironmentSaved {
  rainRateMmH: number;
}

export class PathEnvironment {
  /** What each source above the horizon, and each surface source, delivered in the last step. */
  arrivals: readonly PathArrival[] = [];
  private rainRateMmH = 0;

  constructor(
    _ctx: EquipmentContext,
    readonly config: Readonly<PathEnvironmentConfig>,
    saved?: PathEnvironmentSaved,
  ) {
    if (saved) this.restore(saved);
  }

  /** Once per step. */
  update({ rainRateMmH, sources }: PathEnvironmentInput): void {
    this.rainRateMmH = rainRateMmH;
    this.arrivals = sources
      .filter((source) => source.kind === 'surface' || source.direction.elDeg > 0)
      .flatMap((source) =>
        source.carriers.map((carrier) => {
          const loss = this.pathLoss(source, carrier.frequency, rainTiltDeg(carrier.polarization, carrier.rotation));
          return {
            sourceId: source.id,
            direction: { ...source.direction },
            loss,
            carrier: {
              ...carrier,
              frequency: (carrier.frequency * source.dopplerFactor) as RfCarrier['frequency'],
              power: (carrier.power - loss.totalDb) as RfCarrier['power'],
            },
          };
        }),
      );
  }

  /** Loss at the current rain rate, for narrowing, readouts and planning. Changes nothing. */
  pathLoss(path: Omit<PathSource, 'carriers'>, frequencyHz: number, tiltDeg?: number): PathLoss {
    return pathLoss(this.config, path, frequencyHz, this.rainRateMmH, tiltDeg);
  }

  /** Gas and rain along boresight, for `Antenna.systemNoise`. The host adds `receiverK` and `aggregateK`. */
  noiseInput(boresight: Direction, frequencyHz: number, tiltDeg?: number): AntennaNoiseInput {
    const elevationDeg = Math.max(this.config.minElevationDeg, boresight.elDeg);
    return {
      frequencyHz,
      gasAttenuationDb: this.config.gasLossDb(frequencyHz, elevationDeg),
      rainAttenuationDb: rainLossDb(this.config, frequencyHz, elevationDeg, this.rainRateMmH, tiltDeg),
      carrierRainAttenuationDb: rainLossDb(this.config, frequencyHz, boresight.elDeg, this.rainRateMmH, tiltDeg),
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
      return {
        ...carrier,
        frequency: (carrier.frequency * target.dopplerFactor) as RfCarrier['frequency'],
        power: (carrier.power - loss.totalDb - target.pointingLossDb(carrier.frequency)) as RfCarrier['power'],
        ...(carrier.rotation !== undefined && Number.isFinite(shift) ? { rotation: carrier.rotation - (shift as number) } : {}),
      };
    });
  }

  snapshot(): PathEnvironmentSaved {
    return { rainRateMmH: this.rainRateMmH };
  }

  restore(saved: PathEnvironmentSaved): void {
    this.rainRateMmH = saved.rainRateMmH;
  }
}
