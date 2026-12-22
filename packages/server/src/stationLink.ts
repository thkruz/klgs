/**
 * The link budget of the first station, joined here from three packages: the craft's side from space-link, the path from
 * `PathEnvironment`, and the dish from the equipment models. The pedestal program-tracks the scheduled orbit and the
 * craft is where its own orbit puts it, so the angle between the two is the pointing error.
 */
import { Antenna, Pedestal, S_BAND_LEO_3M7, SignalOrigin, beamwidthDeg, dishReferenceHz, feedLossDb, fnv1a, noiseFigureToK, randomStreams } from '@klgs/equipment';
import type { EquipmentContext, RfCarrier, SystemNoise } from '@klgs/equipment';
import { PathEnvironment, authoredRainCellFactor } from '@klgs/rf-environment';
import type { GasLoss } from '@klgs/rf-environment';
import { DEFAULT_GROUND_RADIO, directionBudget, linkState } from '@klgs/space-link';
import type { CraftRadio, GroundRadio, LinkGeometry, LinkState, Pointing } from '@klgs/space-link';
import { P676_MIN_GHZ, gasSlantAttenuation } from 'ootk';
import type { Degrees, Hertz } from 'ootk';
import { wattsToDbw } from 'rftk';

const TARGET = 'craft';
/** Longest step of the servo, mission ms. */
const SERVO_STEP_MS = 500;
/** Over a longer gap, or back in time, the dish is put on the prediction: it was tracking while nobody asked. */
const MAX_FOLLOW_MS = 10_000;

/**
 * Clear-sky gas loss from ITU-R P.676-13 Annex 1 in the global mean reference atmosphere, for a station at sea level.
 * It comes from ootk because rftk has the same method without its spectral lines, which the caller must supply. Below
 * 1 GHz, where the method ends, no gas is charged.
 */
const gasLossDb: GasLoss = (frequencyHz, elevationDeg) =>
  frequencyHz < P676_MIN_GHZ * 1e9 ? 0 : gasSlantAttenuation(frequencyHz as Hertz, elevationDeg as Degrees);

/** The rain height is assumed, a typical value for middle latitudes in summer. */
const PATH = { gasLossDb, rainPathFactor: authoredRainCellFactor, rainHeightKm: 4, minElevationDeg: 1 };

/** The equipment side of the station's link. Dish, feed loss and antenna noise are the dish description's, not here. */
export interface StationRadio {
  /** The receiver's own noise at the LNA input, without the antenna's. Null while nothing can receive. */
  receive: { receiverK: number } | null;
  transmit: GroundRadio['transmit'];
}

/** Healthy equipment when no model of it runs. */
export const DEFAULT_STATION_RADIO: StationRadio = {
  receive: { receiverK: noiseFigureToK(S_BAND_LEO_3M7.lnaNoiseFigureDb!) },
  transmit: DEFAULT_GROUND_RADIO.transmit,
};

const carrier = (signalId: string, frequencyHz: number, powerDbm: number, origin: SignalOrigin): RfCarrier => ({
  signalId, frequency: frequencyHz as RfCarrier['frequency'], power: powerDbm as RfCarrier['power'],
  // Neither side says how wide its carrier is, and nothing in the budget depends on it.
  bandwidth: 1e6 as RfCarrier['bandwidth'], modulation: 'QPSK', fec: '1/2', polarization: 'RHCP', isDegraded: false, origin,
});

export class StationLink {
  private readonly ctx: EquipmentContext;
  private readonly antenna: Antenna;
  private readonly environment: PathEnvironment;
  private pedestal: Pedestal | null = null;
  /** Mission time the pedestal has reached. */
  private atMs = 0;

  /** `rainRateMmH` is the rain at the station now, asked at every budget. */
  constructor(seed: string, private rainRateMmH: () => number = () => 0) {
    this.ctx = { clock: { runMs: () => this.atMs, nowMs: () => this.atMs }, random: randomStreams(fnv1a(seed)) };
    this.antenna = new Antenna(this.ctx, S_BAND_LEO_3M7);
    this.environment = new PathEnvironment(this.ctx, PATH);
  }

  /** Program-tracks up to `utcMs` and returns where the dish points then. */
  track(utcMs: number, predict: (utcMs: number) => Pointing): Pointing {
    const gapMs = utcMs - this.atMs;
    if (!this.pedestal || gapMs > MAX_FOLLOW_MS || gapMs < -MAX_FOLLOW_MS) {
      const { azDeg, elDeg } = predict(utcMs);
      const el = Math.max(0, elDeg);
      this.atMs = utcMs;
      this.pedestal = new Pedestal(this.ctx, { polType: 'circular' }, {
        state: { trackingMode: 'program-track', targetId: TARGET, azimuthDeg: azDeg, elevationDeg: el, targetAzimuthDeg: azDeg, targetElevationDeg: el },
      });
    }
    // A time slightly behind, from a fresh craft state, waits for the clock to catch up.
    while (this.atMs < utcMs) {
      const frameMs = Math.min(SERVO_STEP_MS, utcMs - this.atMs);
      this.atMs += frameMs;
      this.pedestal.update({
        prediction: predict(this.atMs), frameMs,
        beamwidthDeg: beamwidthDeg(this.antenna.config, dishReferenceHz(this.antenna.config)), patternLossDb: (off) => this.antenna.pointingLossDb(off),
      });
    }
    return { azDeg: this.pedestal.normalizedAzimuthDeg, elDeg: this.pedestal.state.elevationDeg };
  }

  /**
   * Noise at the LNA input along the boresight, in the rain of the last budget. Before the first `track` the dish is
   * taken to be stowed at the zenith.
   */
  systemNoise(frequencyHz: number, receiverK: number): SystemNoise {
    const boresight = this.pedestal
      ? { azDeg: this.pedestal.normalizedAzimuthDeg, elDeg: this.pedestal.state.elevationDeg }
      : { azDeg: 0, elDeg: 90 };
    return this.antenna.systemNoise({ ...this.environment.noiseInput(boresight, frequencyHz), receiverK });
  }

  /** Both directions for the dish as `track` left it. Call `track` first. */
  budget(craft: CraftRadio, station: StationRadio, g: LinkGeometry): LinkState {
    const pedestal = this.pedestal!;
    // Visibility, the craft's antenna and the Doppler shift are space-link's; its two directions are replaced below.
    const state = linkState(craft, DEFAULT_GROUND_RADIO, g, { azDeg: pedestal.normalizedAzimuthDeg, elDeg: pedestal.state.elevationDeg });
    const direction = { azDeg: g.azDeg, elDeg: g.elDeg };
    const offAxisDeg = pedestal.separationDeg(direction);
    const windDeg = pedestal.windDePointingDeg;
    const path = { id: TARGET, direction, rangeKm: g.rangeKm, dopplerFactor: g.dopplerFactor };
    const craftGainDb = state.antenna.gainDbi - craft.lineLossDb;
    const eirpDbm = wattsToDbw(craft.downlink.powerW) + 30 + craftGainDb;

    this.environment.update({
      rainRateMmH: this.rainRateMmH(),
      sources: [{ ...path, kind: 'space', carriers: [carrier('downlink', craft.downlink.frequencyHz, eirpDbm, SignalOrigin.SATELLITE_RX)] }],
    });
    const { transmit, receive } = station;
    const upHz = craft.uplink.frequencyHz;
    // The station radio states the power at the feed. The antenna charges the feed loss itself, so it gets the power ahead of that loss.
    const txDbm = transmit && wattsToDbw(transmit.powerAtFeedW) + 30 + feedLossDb(this.antenna.config, upHz);
    this.antenna.update({
      isLive: true, isLoopback: false, polarizationDeg: 0, windDePointingDeg: windDeg,
      rxArrivals: this.environment.arrivals.map((a) => ({ carrier: a.carrier, offAxisDeg })),
      txCarriers: txDbm === null ? [] : [carrier('uplink', upHz, txDbm, SignalOrigin.ANTENNA_TX)],
    });
    const [down] = this.antenna.rxOutputs;
    const [up] = this.environment.uplink(this.antenna.txOutputs, {
      ...path, pointingLossDb: (frequencyHz) => this.antenna.pointingLossDb(offAxisDeg, frequencyHz, windDeg),
    });

    return {
      ...state,
      pointingErrorDeg: offAxisDeg,
      down: state.visible && receive && down
        ? directionBudget(down.power - 30, this.systemNoise(craft.downlink.frequencyHz, receive.receiverK).systemK, craft.downlink) : null,
      up: state.visible && up ? directionBudget(up.power - 30 + craftGainDb, craft.uplink.systemTemperatureK, craft.uplink) : null,
    };
  }
}
