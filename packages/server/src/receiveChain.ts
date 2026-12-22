import { LNB_FRONT_END_GAIN_DB, RfFrontEnd, SignalOrigin, SimulationClock, TapPoint, fnv1a, randomStreams } from '@klgs/equipment';
import type { RfCarrier, RfFrontEndInput, RfFrontEndSnapshot } from '@klgs/equipment';
import type { ReceiveChainView } from '@klgs/mission/api';
import { DEFAULT_GROUND_RADIO } from '@klgs/space-link';
import type { GroundRadio } from '@klgs/space-link';
import { cascadeNoise, noiseFigureDbToTemperatureK } from 'rftk';

/** S-band downlink of the first station. */
const DOWNLINK_HZ = 2245e6;
/** Local oscillator that puts the downlink inside the LNB's IF passband: 4000 - 2245 = 1755 MHz. */
const LO_MHZ = 4000;
const LNB_GAIN_DB = 55;
/** System noise temperature of the healthy station, K: what the link assumes without any equipment model. */
const HEALTHY_SYSTEM_K = DEFAULT_GROUND_RADIO.receive!.systemTemperatureK;
const STEPS_PER_SECOND = 60;
/** Most steps run for one gap. Older time only moves the clock, so warm-up and lock timers still see it. */
export const MAX_CATCH_UP_STEPS = 300;
/** Devices whose conditions concern receive. */
const RECEIVE_MODULES = new Set(['lnb', 'filter', 'notchFilter', 'agc', 'gpsdo']);

/**
 * Where the chain's carriers enter, relative to the link's carrier. The link gives the power at the LNA input, with dish
 * gain and feed loss already counted. A healthy front end adds no loss between its feed port and its LNA (its nominal
 * feed loss is part of that figure), so the same power goes in.
 */
export const feedCarrierDbm = (lnaInputDbm: number): number => lnaInputDbm;

/** The receive equipment of the first station, stepped in fixed steps along the session's time. */
export class ReceiveChain {
  readonly frontEnd: RfFrontEnd;
  /** Antenna noise at the LNA input, K: what the LNB's own noise leaves of the healthy system temperature. */
  readonly antennaNoiseK: number;
  private readonly clock: SimulationClock;
  private readonly startMs: number;
  private steps = 0;
  private carrierDbm: number | null = null;

  constructor(seed: string, private now: () => number) {
    this.startMs = now();
    this.clock = new SimulationClock(this.startMs, STEPS_PER_SECOND);
    this.frontEnd = new RfFrontEnd({ clock: this.clock, random: randomStreams(fnv1a(seed)) });
    const { lnb, omt } = this.frontEnd;
    omt.state.rxPolarization = 'RHCP';
    lnb.state.loFrequency = LO_MHZ as typeof lnb.state.loFrequency;
    lnb.state.gain = LNB_GAIN_DB as typeof lnb.state.gain;
    // Start at the settled noise temperature of an LNB that has been on for a while.
    lnb.state.noiseTemperature = cascadeNoise([
      { gainDb: LNB_FRONT_END_GAIN_DB, noiseTemperatureK: noiseFigureDbToTemperatureK(lnb.state.lnaNoiseFigure) },
      { gainDb: 0, noiseTemperatureK: noiseFigureDbToTemperatureK(lnb.state.mixerNoiseFigure) },
    ]).noiseTemperatureK;
    this.antennaNoiseK = HEALTHY_SYSTEM_K - lnb.state.noiseTemperature;
  }

  /** Runs the steps that are due, with this carrier at the LNA input (null: no signal). */
  step(carrierDbm: number | null): void {
    const due = Math.floor(((this.now() - this.startMs) * STEPS_PER_SECOND) / 1000) - this.steps;
    if (due <= 0) return;
    const run = Math.min(due, MAX_CATCH_UP_STEPS);
    this.clock.step(due - run);
    this.carrierDbm = carrierDbm;
    const input = this.input();
    for (let i = 0; i < run; i++) {
      this.clock.step();
      this.frontEnd.update(input);
    }
    this.steps += due;
  }

  /** The ground side of the link as of the last step. */
  ground(): GroundRadio {
    const systemTemperatureK = this.systemTemperatureK();
    return {
      ...DEFAULT_GROUND_RADIO,
      receive: systemTemperatureK === null ? null : { systemTemperatureK, feedLossDb: DEFAULT_GROUND_RADIO.receive!.feedLossDb },
    };
  }

  view(): ReceiveChainView {
    const { lnb, gpsdo, filter, agc } = this.frontEnd;
    const taps = this.frontEnd.tapCarriers();
    return {
      lnb: {
        powered: lnb.isLivePowered,
        referenceLocked: lnb.isLivePowered && lnb.state.isExtRefLocked,
        gainDb: lnb.state.gain,
        noiseTemperatureK: lnb.state.noiseTemperature,
      },
      gpsdo: { locked: gpsdo.state.isLocked, warmingUp: gpsdo.state.warmupTimeRemaining > 0 },
      ifBandwidthHz: filter.state.bandwidth * 1e6,
      agcGainDb: agc.state.currentGain,
      lnaInputDbm: this.carrierDbm === null ? null : (taps[TapPoint.RX_RF_POST_OMT][0]?.power ?? null),
      outputDbm: taps[TapPoint.RX_IF][0]?.power ?? null,
      systemTemperatureK: this.systemTemperatureK(),
      conditions: this.frontEnd.conditions().filter((c) => RECEIVE_MODULES.has(c.module)).map((c) => c.code),
    };
  }

  snapshot(): RfFrontEndSnapshot { return this.frontEnd.snapshot(); }

  /** Antenna noise plus the LNB's own; null while the LNB cannot receive. */
  private systemTemperatureK(): number | null {
    const { lnb } = this.frontEnd;
    return lnb.isLivePowered ? this.antennaNoiseK + lnb.state.noiseTemperature : null;
  }

  private input(): RfFrontEndInput {
    const carriers: RfCarrier[] = this.carrierDbm === null ? [] : [{
      signalId: 'downlink', frequency: DOWNLINK_HZ as RfCarrier['frequency'], power: feedCarrierDbm(this.carrierDbm) as RfCarrier['power'],
      // The link does not say how wide the carrier is; 1 MHz sits well inside the IF filter.
      bandwidth: 1e6 as RfCarrier['bandwidth'], modulation: 'QPSK', fec: '1/2', polarization: 'RHCP', isDegraded: false,
      origin: SignalOrigin.SATELLITE_RX,
    }];
    return {
      antenna: {
        isPowered: true, rxCarriers: carriers, noiseAtLnaK: this.antennaNoiseK, polarizationDeg: 0, isLoopback: false,
        isRepositioning: false, isLinearFeed: false,
      },
      transmit: { carriers: [], loopbackCarriers: [] },
      gnss: { isSignalAvailable: true, disturbance: null },
      plant: { isLnbSupplyPowered: true, preLnaLossDb: 0, postLnaLossDb: 0 },
    };
  }
}
