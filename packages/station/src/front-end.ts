import { LNB_FRONT_END_GAIN_DB, RfFrontEnd, SignalOrigin, SimulationClock, TapPoint } from '@klgs/equipment';
import type { EquipmentContext, Polarization, RfCarrier, RfFrontEndInput, RfFrontEndSnapshot } from '@klgs/equipment';
import { cascadeNoise, noiseFigureDbToTemperatureK } from 'rftk';
import type { ReceiveChainView } from './types';

const STEPS_PER_SECOND = 60;
/** Most steps run for one gap. Older time only moves the clock, so warm-up and lock timers still see it. */
export const MAX_CATCH_UP_STEPS = 300;
/** Devices whose conditions concern receive. */
const RECEIVE_MODULES = new Set(['lnb', 'filter', 'notchFilter', 'agc', 'gpsdo']);

export interface ReceiveSettings {
  /** Puts the downlink inside the LNB's IF passband. */
  loMHz: number;
  lnbGainDb: number;
  polarization: Exclude<Polarization, null>;
}

/** What the antenna hands the front end. */
export interface FrontEndArrival {
  /** The carrier at the LNA input, with dish gain and feed loss already counted. Null: no signal. */
  carrier: RfCarrier | null;
  /** Antenna noise at the LNA input, K. The feed's own noise is in it, the LNB's is not. */
  antennaNoiseK: number;
}

export interface FrontEndSnapshot {
  steps: number;
  arrival: FrontEndArrival | null;
  equipment: RfFrontEndSnapshot;
}

/** The station's RF front end, run in fixed steps along the running time of the station's clock. */
export class StationFrontEnd {
  readonly equipment: RfFrontEnd;
  private readonly clock = new SimulationClock(0, STEPS_PER_SECOND);
  private steps = 0;
  private arrival: FrontEndArrival | null = null;

  constructor(private readonly ctx: EquipmentContext, receive: ReceiveSettings) {
    this.equipment = new RfFrontEnd({ clock: { runMs: () => this.clock.runMs(), nowMs: () => ctx.clock.nowMs() }, random: ctx.random });
    const { lnb, omt } = this.equipment;
    omt.state.rxPolarization = receive.polarization;
    lnb.state.loFrequency = receive.loMHz as typeof lnb.state.loFrequency;
    lnb.state.gain = receive.lnbGainDb as typeof lnb.state.gain;
    // Start at the settled noise temperature of an LNB that has been on for a while.
    lnb.state.noiseTemperature = cascadeNoise([
      { gainDb: LNB_FRONT_END_GAIN_DB, noiseTemperatureK: noiseFigureDbToTemperatureK(lnb.state.lnaNoiseFigure) },
      { gainDb: 0, noiseTemperatureK: noiseFigureDbToTemperatureK(lnb.state.mixerNoiseFigure) },
    ]).noiseTemperatureK;
  }

  /** Runs the steps that are due. */
  update(arrival: FrontEndArrival): void {
    // The noise is a reading of this moment. The carrier is what the last step had on the line.
    this.arrival = { carrier: this.arrival?.carrier ?? null, antennaNoiseK: arrival.antennaNoiseK };
    const due = Math.floor((this.ctx.clock.runMs() * STEPS_PER_SECOND) / 1000) - this.steps;
    if (due <= 0) return;
    const run = Math.min(due, MAX_CATCH_UP_STEPS);
    this.skip(due - run);
    this.arrival = arrival;
    const input = this.input(arrival);
    for (let i = 0; i < run; i++) {
      this.skip(1);
      this.equipment.update(input);
    }
  }

  private skip(steps: number): void {
    this.clock.step(steps);
    this.steps += steps;
  }

  /**
   * The receiver's own noise at the LNA input as of the last step, K, or null while nothing can receive. The LNB's noise
   * covers its LNA and mixer. The passive losses after its gain of 55 dB would add under 0.1 K and are left out.
   */
  get receiverK(): number | null {
    const { lnb } = this.equipment;
    return lnb.isLivePowered ? lnb.state.noiseTemperature : null;
  }

  receiveView(): ReceiveChainView {
    const { lnb, gpsdo, filter, agc } = this.equipment;
    const taps = this.equipment.tapCarriers();
    const receiverK = this.receiverK;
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
      lnaInputDbm: this.arrival?.carrier ? (taps[TapPoint.RX_RF_POST_OMT][0]?.power ?? null) : null,
      outputDbm: taps[TapPoint.RX_IF][0]?.power ?? null,
      systemTemperatureK: receiverK !== null && this.arrival ? this.arrival.antennaNoiseK + receiverK : null,
      conditions: this.equipment.conditions().filter((c) => RECEIVE_MODULES.has(c.module)).map((c) => c.code),
    };
  }

  snapshot(): FrontEndSnapshot {
    return structuredClone({ steps: this.steps, arrival: this.arrival, equipment: this.equipment.snapshot() });
  }

  restore(saved: FrontEndSnapshot): void {
    if (saved.steps < this.steps) throw new Error('a front end restores a snapshot from its own past only into a new station');
    this.skip(saved.steps - this.steps);
    this.arrival = structuredClone(saved.arrival);
    this.equipment.restore(saved.equipment);
  }

  private input({ carrier, antennaNoiseK }: FrontEndArrival): RfFrontEndInput {
    return {
      antenna: {
        isPowered: true, rxCarriers: carrier ? [{ ...carrier, origin: SignalOrigin.SATELLITE_RX }] : [], noiseAtLnaK: antennaNoiseK, polarizationDeg: 0,
        isLoopback: false, isRepositioning: false, isLinearFeed: false,
      },
      transmit: { carriers: [], loopbackCarriers: [] },
      gnss: { isSignalAvailable: true, disturbance: null },
      plant: { isLnbSupplyPowered: true, preLnaLossDb: 0, postLnaLossDb: 0 },
    };
  }
}
