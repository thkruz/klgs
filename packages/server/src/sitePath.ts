import { KLSAT_TLE, OrbitModel } from '@klgs/passes';
import type { ScheduleMeta } from '@klgs/passes';
import { DEFAULT_GROUND_RADIO, KLSAT_NADIR, directionBudget, geometry, linkState, nadirLook } from '@klgs/space-link';
import type { CraftRadio, CraftState, Direction, LinkGeometry, LinkState } from '@klgs/space-link';
import { linkPredictor, predictPass } from '@klgs/station';
import type { GroundStationConfig, GroundStationOutput, LinkPrediction, StationTarget } from '@klgs/station';
import type { PredictedPass } from '@klgs/station/types';
import { wattsToDbw } from 'rftk';

/** The craft's receiver finds an uplink this far off its frequency. Assumed: no craft declares it. It follows Doppler itself. */
const UPLINK_ACQUIRE_HZ = 100e3;
/** Eb/N0 at which a command frame nearly always arrives, the reference of the uplink margin with coded frames. */
export const CODED_UPLINK_EBN0_DB = 8.5;
/** Spacing of the predicted points of a pass, s. */
const PREDICTION_STEP_S = 10;

type Position = ScheduleMeta['station'];

export const lessBy = <T extends { ebN0Db: number; marginDb: number }>(d: T, db: number): T => (db ? { ...d, ebN0Db: d.ebN0Db - db, marginDb: d.marginDb - db } : d);

/** The path as it really is at one moment, before the station has done anything with it. */
export interface PathNow {
  geometry: LinkGeometry;
  /** Visibility, the craft's antenna and the Doppler shift. */
  link: LinkState;
  /** What the station follows and receives. */
  target: StationTarget;
  /**
   * Both budgets of what the station received and sends, each with the extra noise of its direction in dB. `up` is at the
   * craft and null when the craft does not hear the station.
   */
  budgets(output: GroundStationOutput, noiseDb: { down: number; up: number }): { down: GroundStationOutput['downlink']; up: Direction | null };
}

/**
 * The path between one site and one spacecraft: geometry, Doppler and both budgets. It holds no equipment; the site's
 * position and configuration come with each question.
 */
export class SitePath {
  /** `tle`: the orbit in which the ground expects the spacecraft. */
  constructor(private readonly tle: () => [string, string] = () => KLSAT_TLE) {}
  private model: { key: string; orbit: OrbitModel } | null = null;
  private predictionMade: { key: string; config: Readonly<GroundStationConfig>; prediction: LinkPrediction } | null = null;

  /** The ground's own prediction for this station. */
  orbit(station: Position): OrbitModel {
    const tle = this.tle(), key = JSON.stringify([station, tle]);
    if (this.model?.key !== key) this.model = { key, orbit: new OrbitModel(tle, station) };
    return this.model.orbit;
  }

  /** `craft` is the true state of the spacecraft, `radio` what it declared. */
  at(radio: CraftRadio, craft: CraftState, station: Position): PathNow {
    const { downlink, uplink, lineLossDb } = radio;
    const g = geometry(craft, station);
    // The two budgets of `linkState` are for a plain dish and are not used.
    const link = linkState(radio, DEFAULT_GROUND_RADIO, g, g);
    const craftGainDb = link.antenna.gainDbi - lineLossDb;
    return {
      geometry: g, link,
      target: {
        direction: { azDeg: g.azDeg, elDeg: g.elDeg }, rangeKm: g.rangeKm, dopplerFactor: g.dopplerFactor, isTransmitting: craft.transmitting,
        downlink: { ...downlink, bitRateBps: craft.downlinkBitRateBps ?? downlink.bitRateBps, eirpDbm: wattsToDbw(downlink.powerW) + 30 + craftGainDb },
      },
      budgets: ({ downlink: received, uplink: sent }, noiseDb) => {
        const isHeard = sent !== null && Math.abs(sent.frequencyHz - uplink.frequencyHz) <= UPLINK_ACQUIRE_HZ;
        const clean = isHeard ? directionBudget(sent.isotropicPowerDbm - 30 + craftGainDb, uplink.systemTemperatureK, uplink) : null;
        return { down: received && lessBy(received, noiseDb.down), up: clean && lessBy(clean, noiseDb.up) };
      },
    };
  }

  /**
   * The margins the ground expects over one pass, from its own orbit prediction, the published radio and its station in
   * good order. `framed`: the craft uses coded frames.
   */
  prediction(config: Readonly<GroundStationConfig>, radio: CraftRadio, station: Position, pass: PredictedPass, framed: boolean): LinkPrediction {
    const key = JSON.stringify([station, pass, radio, framed, this.tle()]);
    if (this.predictionMade?.key !== key || this.predictionMade.config !== config) {
      const { sat } = this.orbit(station);
      const at = linkPredictor(config, radio, (utcMs) => {
        const { position, velocity } = sat.eci(new Date(utcMs))!;
        return nadirLook(radio, station, { utcMs, rKm: [position.x, position.y, position.z], vKmS: [velocity.x, velocity.y, velocity.z] });
      });
      let points = predictPass(at, pass, PREDICTION_STEP_S);
      // With coded frames the uplink has another reference, the same as the instructor's view uses.
      const shiftDb = framed ? radio.uplink.requiredEbN0Db - CODED_UPLINK_EBN0_DB : 0;
      points = points.map((p) => ({ ...p, upMarginDb: p.upMarginDb === null ? null : p.upMarginDb + shiftDb }));
      this.predictionMade = { key, config, prediction: { assumption: { pointing: 'nadir', ...structuredClone(KLSAT_NADIR) }, pass, stepS: PREDICTION_STEP_S, bitRateBps: radio.downlink.bitRateBps, points } };
    }
    return this.predictionMade.prediction;
  }
}
