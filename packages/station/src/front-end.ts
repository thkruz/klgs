import { LNB_FRONT_END_GAIN_DB, RfFrontEnd, SignalOrigin, SimulationClock, TapPoint } from '@klgs/equipment';
import type { EquipmentContext, HpaState, IfCarrier, Polarization, RfCarrier, RfFrontEndInput, RfFrontEndSnapshot } from '@klgs/equipment';
import { cascadeNoise, noiseFigureDbToTemperatureK } from 'rftk';
import { linkCarrier } from './link';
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

export interface TransmitSettings {
  polarization: Exclude<Polarization, null>;
  /** Power of the modem's carrier at the BUC input. */
  modemDbm: number;
  buc: { loMHz: number; filterHz: readonly [low: number, high: number]; gainDb: number; saturationDbm: number };
  /** The level control holds the output at `p1dbDbm - backOffDb`. */
  hpa: { type: NonNullable<HpaState['amplifierType']>; p1dbDbm: number; smallSignalGainDb: number; backOffDb: number };
}

/** What the front end gets for one step. */
export interface FrontEndArrival {
  /** The carrier at the LNA input, with dish gain and feed loss already counted. Null: no signal. */
  carrier: RfCarrier | null;
  /** Antenna noise at the LNA input, K. The feed's own noise is in it, the LNB's is not. */
  antennaNoiseK: number;
  /** Frequency the uplink is tuned to. */
  uplinkHz: number;
  /** The plant supplies the devices. */
  isPlantPowered: boolean;
}

/** The power switches as they were when the plant went out. */
interface Switches { buc: boolean; hpa: boolean; gpsdo: boolean }

export interface FrontEndSnapshot {
  steps: number;
  isStarted: boolean;
  switches: Switches | null;
  arrival: FrontEndArrival | null;
  equipment: RfFrontEndSnapshot;
}

/** The station's RF front end, run in fixed steps along the running time of the station's clock. */
export class StationFrontEnd {
  readonly equipment: RfFrontEnd;
  private readonly clock = new SimulationClock(0, STEPS_PER_SECOND);
  private steps = 0;
  private arrival: FrontEndArrival | null = null;
  private isStarted = false;
  private switches: Switches | null = null;

  constructor(private readonly ctx: EquipmentContext, receive: ReceiveSettings, private readonly transmit: TransmitSettings) {
    this.equipment = new RfFrontEnd({ clock: { runMs: () => this.clock.runMs(), nowMs: () => ctx.clock.nowMs() }, random: ctx.random });
    this.setUpTransmit();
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

  private setUpTransmit(): void {
    const { polarization, buc, hpa } = this.transmit;
    const saved = this.equipment.snapshot();
    Object.assign(saved.buc.state, {
      loFrequency: buc.loMHz, filterLowHz: buc.filterHz[0], filterHighHz: buc.filterHz[1], gain: buc.gainDb, saturationPower: buc.saturationDbm,
    });
    Object.assign(saved.hpa.state, {
      amplifierType: hpa.type, p1db: hpa.p1dbDbm, smallSignalGain: hpa.smallSignalGainDb, backOff: hpa.backOffDb, isHpaEnabled: true, isHpaSwitchEnabled: true,
    });
    // The dish description has the loss from the amplifier to the feed, so a healthy OMT adds none.
    Object.assign(saved.omt.state, { txPolarization: polarization, insertionLoss: 0 });
    saved.omt.memory.nominalInsertionLossDb = 0;
    this.equipment.restore(saved);
  }

  /** Brings a new front end up to the outputs of one that has been on for a while. Call it before the first reading. */
  start(tuning: Pick<FrontEndArrival, 'uplinkHz' | 'isPlantPowered'>): void {
    if (this.isStarted) return;
    this.isStarted = true;
    this.supply(tuning.isPlantPowered);
    this.equipment.update(this.input({ ...tuning, carrier: null, antennaNoiseK: 0 }));
  }

  /** Runs the steps that are due. */
  update(arrival: FrontEndArrival): void {
    this.supply(arrival.isPlantPowered);
    // The noise is a reading of this moment. The carrier is what the last step had on the line.
    this.arrival = { ...arrival, carrier: this.arrival?.carrier ?? null };
    const due = Math.floor((this.ctx.clock.runMs() * STEPS_PER_SECOND) / 1000) - this.steps;
    if (due <= 0) return;
    const run = Math.min(due, MAX_CATCH_UP_STEPS);
    this.skip(due - run);
    this.arrival = arrival;
    for (let i = 0; i < run; i++) {
      this.skip(1);
      this.equipment.update(this.input(arrival));
    }
  }

  /** The devices lose power with the plant. When it returns, their switches are where they were. */
  private supply(isPowered: boolean): void {
    const { buc, hpa, gpsdo } = this.equipment;
    if (!isPowered) {
      this.switches ??= { buc: buc.state.isPowered, hpa: hpa.state.isPowered, gpsdo: gpsdo.state.isPowered };
      buc.state.isPowered = false;
      hpa.state.isPowered = false;
      if (gpsdo.state.isPowered) gpsdo.setPower(false);
    } else if (this.switches) {
      buc.state.isPowered = this.switches.buc;
      hpa.state.isPowered = this.switches.hpa;
      if (this.switches.gpsdo) gpsdo.setPower(true);
      this.switches = null;
    }
  }

  /** The modem sends only through an up-converter that is locked to its reference and not muted. */
  private get canSend(): boolean {
    const { isPowered, isExtRefLocked, isMuted } = this.equipment.buc.state;
    return isPowered && isExtRefLocked && !isMuted;
  }

  /** The uplink behind the OMT as of the last step. Empty while the transmit chain gives no power. */
  get transmitted(): readonly RfCarrier[] {
    const { hpa, omt } = this.equipment;
    return this.canSend && hpa.state.isPowered && hpa.state.isHpaEnabled ? omt.outputs.tx : [];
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
    return structuredClone({ steps: this.steps, isStarted: this.isStarted, switches: this.switches, arrival: this.arrival, equipment: this.equipment.snapshot() });
  }

  restore(saved: FrontEndSnapshot): void {
    if (saved.steps < this.steps) throw new Error('a front end restores a snapshot from its own past only into a new station');
    this.skip(saved.steps - this.steps);
    this.isStarted = saved.isStarted;
    this.switches = structuredClone(saved.switches);
    this.arrival = structuredClone(saved.arrival);
    this.equipment.restore(saved.equipment);
  }

  private input({ carrier, antennaNoiseK, uplinkHz, isPlantPowered }: FrontEndArrival): RfFrontEndInput {
    const { modemDbm, buc, polarization } = this.transmit;
    const uplink = { ...linkCarrier('uplink', uplinkHz - buc.loMHz * 1e6, modemDbm, SignalOrigin.TRANSMITTER, polarization) } as unknown as IfCarrier;
    return {
      antenna: {
        isPowered: true, rxCarriers: carrier ? [carrier] : [], noiseAtLnaK: antennaNoiseK, polarizationDeg: 0,
        isLoopback: false, isRepositioning: false, isLinearFeed: false,
      },
      transmit: { carriers: isPlantPowered && this.canSend ? [uplink] : [], loopbackCarriers: [] },
      gnss: { isSignalAvailable: true, disturbance: null },
      plant: { isLnbSupplyPowered: isPlantPowered, preLnaLossDb: 0, postLnaLossDb: 0 },
    };
  }
}
