/**
 * The link budget of the first station, joined here from three packages: the craft's side from space-link, the path from
 * `PathEnvironment`, and the dish from the equipment models. The pedestal program-tracks the scheduled orbit and the
 * craft is where its own orbit puts it, so the angle between the two is the pointing error.
 */
import { Antenna, Pedestal, S_BAND_LEO_3M7, SignalOrigin, beamwidthDeg, dishReferenceHz, feedLossDb, fnv1a, randomStreams } from '@klgs/equipment';
import type { EquipmentContext, RfCarrier } from '@klgs/equipment';
import { PathEnvironment, authoredRainCellFactor } from '@klgs/rf-environment';
import { directionBudget, linkState } from '@klgs/space-link';
import type { CraftRadio, GroundRadio, LinkGeometry, LinkState, Pointing } from '@klgs/space-link';
import { wattsToDbw } from 'rftk';

const TARGET = 'craft';
/** Longest step of the servo, mission ms. */
const SERVO_STEP_MS = 500;
/** Over a longer gap, or back in time, the dish is put on the prediction: it was tracking while nobody asked. */
const MAX_FOLLOW_MS = 10_000;

/** No gas and no rain yet: what they cost is in the ground radio's extra loss. The rain height is unused without rain. */
const PATH = { gasLossDb: () => 0, rainPathFactor: authoredRainCellFactor, rainHeightKm: 4, minElevationDeg: 1 };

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

  constructor(seed: string) {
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

  /** Both directions for the dish as `track` left it. Call `track` first. */
  budget(craft: CraftRadio, ground: GroundRadio, g: LinkGeometry): LinkState {
    const pedestal = this.pedestal!;
    // Visibility, the craft's antenna and the Doppler shift are space-link's; its two directions are replaced below.
    const state = linkState(craft, ground, g, { azDeg: pedestal.normalizedAzimuthDeg, elDeg: pedestal.state.elevationDeg });
    const direction = { azDeg: g.azDeg, elDeg: g.elDeg };
    const offAxisDeg = pedestal.separationDeg(direction);
    const windDeg = pedestal.windDePointingDeg;
    const path = { id: TARGET, direction, rangeKm: g.rangeKm, dopplerFactor: g.dopplerFactor, extraLossDb: ground.pathExtraLossDb };
    const craftGainDb = state.antenna.gainDbi - craft.lineLossDb;
    const eirpDbm = wattsToDbw(craft.downlink.powerW) + 30 + craftGainDb;

    this.environment.update({
      rainRateMmH: 0,
      sources: [{ ...path, kind: 'space', carriers: [carrier('downlink', craft.downlink.frequencyHz, eirpDbm, SignalOrigin.SATELLITE_RX)] }],
    });
    const { transmit, receive } = ground;
    const upHz = craft.uplink.frequencyHz;
    // The ground radio states the power at the feed. The antenna charges the feed loss itself, so it gets the power ahead of that loss.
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
      down: state.visible && receive && down ? directionBudget(down.power - 30, receive.systemTemperatureK, craft.downlink) : null,
      up: state.visible && up ? directionBudget(up.power - 30 + craftGainDb, craft.uplink.systemTemperatureK, craft.uplink) : null,
    };
  }
}
