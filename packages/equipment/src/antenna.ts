import { eirpDbw, gOverTDbPerK } from 'rftk';
import { type DishConfig, S_BAND_LEO_3M7 } from './antenna-config';
import { type AntennaPattern, dishPattern } from './antenna-pattern';
import type { EquipmentContext } from './context';
import { dbToLinearPower, linearPowerToDb } from './db';
import * as dish from './dish';
import { groundFraction, type PatternRings, patternRings } from './ground-noise';
import { noiseFigureToK, noiseRiseDb, noiseRiseToK, type SystemNoise, type SystemNoiseInputs, systemNoiseTemperature, T0_K, thermalNoiseDbm } from './noise';
import { replaceState } from './restore';
import { SignalOrigin } from './signal-origin';
import type { dBm, RfCarrier } from './units';

const SUN_TRANSIT_CONDITION_DB = 0.5;
const SKEW_CONDITION_DEG = 45;

export interface AntennaRfState {
  /** Loss of the ice on the feed, dB. */
  iceAccumulationDb: number;
  /** Rise of the system noise while the sun is in the beam, dB. Receive only. */
  skyNoiseRiseDb: number;
  /** Port in use on a circular feed. Undefined is a feed with a port for each hand. */
  circularHandedness?: dish.Handedness;
}

/** Readings of the last update, for `conditions()`. */
export interface AntennaRfMemory {
  isLive: boolean;
  polarizationDeg: number;
  outOfRangeHz: number | null;
}

export interface AntennaArrival {
  /** `power` is what an isotropic antenna at the site would receive, dBm: EIRP less path, gas and rain loss. */
  carrier: RfCarrier;
  /** Angle between boresight and the source, degrees. */
  offAxisDeg: number;
}

export interface AntennaRfInput {
  /** The antenna is powered and operational. */
  isLive: boolean;
  /** The test loop is switched in, so nothing is radiated. */
  isLoopback: boolean;
  /** Feed angle, degrees. */
  polarizationDeg: number;
  /** Wind de-pointing not already in the off-axis angles, degrees. */
  windDePointingDeg?: number;
  rxArrivals: readonly AntennaArrival[];
  /** Transmit carriers at the feed input (OMT). */
  txCarriers: readonly RfCarrier[];
}

/** What the host knows about the path and the receiver, at one frequency. */
export interface AntennaNoiseInput {
  /** Default: the middle of the receive band. */
  frequencyHz?: number;
  /** Elevation of boresight, degrees. Without it the ground pickup is the dish's `spilloverK` at every elevation. */
  elevationDeg?: number;
  /** Gaseous attenuation along the pointing direction, dB. */
  gasAttenuationDb: number;
  /** Rain attenuation along the pointing direction, dB. */
  rainAttenuationDb?: number;
  /**
   * Rain attenuation of the received carrier, dB, charged by the C/N loss readouts. Default: `rainAttenuationDb`. It
   * differs when a host holds the noise model above a lowest elevation and the carrier does not.
   */
  carrierRainAttenuationDb?: number;
  /** Receiver noise temperature, K. Default: from the dish's LNA noise figure. */
  receiverK?: number;
  /** Noise from sources in the sidelobes, K at the LNA input. */
  aggregateK?: number;
}

export type AntennaCondition =
  | { code: 'antenna.ice-on-feed'; iceDb: number }
  | { code: 'antenna.sun-transit'; riseDb: number }
  | { code: 'antenna.polarization-skew'; polarizationDeg: number }
  | { code: 'antenna.frequency-out-of-range'; frequencyHz: number };

/** Frequencies to keep the pattern for. */
const MAX_RING_FREQUENCIES = 16;

const defaultState = (): AntennaRfState => ({ iceAccumulationDb: 0, skyNoiseRiseDb: 0 });
const defaultMemory = (): AntennaRfMemory => ({ isLive: false, polarizationDeg: 0, outOfRangeHz: null });

/**
 * The RF side of an antenna. Pointing is not decided here: the host passes the angle to each source. Path loss, gas
 * and rain are the host's too. The reference plane for carrier power, noise and G/T is the LNA input, behind the feed.
 */
export class Antenna {
  state: AntennaRfState;
  memory: AntennaRfMemory;
  /** Carriers at the LNA input, to the OMT. */
  rxOutputs: RfCarrier[] = [];
  /** Radiated carriers: EIRP on boresight, dBm. Take `pointingLossDb` off for each direction. */
  txOutputs: RfCarrier[] = [];
  /**
   * The pattern in rings at the frequencies used, Hz, with the part that sees the ground at the zenith, and the part above
   * that at the last elevation asked for. It follows from the configuration and the elevation, so it is not saved.
   */
  private readonly groundAt = new Map<number, { rings: PatternRings; zenith: number; elevationDeg: number; aboveZenith: number }>();

  constructor(
    _ctx: EquipmentContext,
    readonly config: Readonly<DishConfig> = S_BAND_LEO_3M7,
    state: Partial<AntennaRfState> = {},
    memory?: AntennaRfMemory,
    /** Default: the pattern of the dish in `config`. */
    readonly pattern: AntennaPattern = dishPattern(config),
  ) {
    this.state = { ...defaultState(), ...state };
    this.memory = { ...(memory ?? defaultMemory()) };
  }

  snapshot(): { state: AntennaRfState; memory: AntennaRfMemory } {
    return { state: { ...this.state }, memory: { ...this.memory } };
  }

  restore(saved: { state: AntennaRfState; memory?: AntennaRfMemory }): void {
    replaceState(this.state, { ...defaultState(), ...saved.state });
    this.memory = { ...(saved.memory ?? defaultMemory()) };
  }

  update(input: AntennaRfInput): void {
    const frequencies = [...input.rxArrivals.map((a) => a.carrier.frequency), ...input.txCarriers.map((c) => c.frequency)];
    this.memory = {
      isLive: input.isLive,
      polarizationDeg: input.polarizationDeg,
      outOfRangeHz: frequencies.find((f) => !dish.isDishFrequencyInRange(this.config, f)) ?? null,
    };
    this.rxOutputs = input.isLive ? input.rxArrivals.map((a) => this.receive(a, input)) : [];
    this.txOutputs = input.isLive && !input.isLoopback ? input.txCarriers.map((c) => this.radiate(c, input.polarizationDeg)) : [];
  }

  /** One arrival at the LNA input: pattern gain toward the source, less polarization mismatch, feed loss and ice. */
  receive({ carrier, offAxisDeg }: AntennaArrival, input: Pick<AntennaRfInput, 'polarizationDeg' | 'windDePointingDeg'>): RfCarrier {
    const theta = dish.effectiveOffAxisDeg(this.config, offAxisDeg, input.windDePointingDeg);
    const gain = this.pattern.gainDbi(theta, carrier.frequency);
    const power = carrier.power + gain - this.polarizationLossDb(carrier, input.polarizationDeg) - this.lossAheadOfLnaDb(carrier.frequency);
    return { ...carrier, power: power as dBm };
  }

  /** One carrier from the feed as EIRP on boresight. A linear one leaves at the feed angle and is charged no polarization loss: the far end couples it. */
  radiate(carrier: RfCarrier, polarizationDeg: number): RfCarrier {
    const power = carrier.power - this.polarizationLossDb(carrier, polarizationDeg) - this.lossAheadOfLnaDb(carrier.frequency) + this.pattern.peakGainDbi(carrier.frequency);
    return {
      ...carrier,
      power: power as dBm,
      origin: SignalOrigin.ANTENNA_TX,
      ...(dish.isAngleCoupled(this.config, carrier.polarization) ? { rotation: polarizationDeg } : {}),
    };
  }

  private polarizationLossDb(carrier: RfCarrier, polarizationDeg: number): number {
    if (dish.isAngleCoupled(this.config, carrier.polarization)) return 0;
    const skew = Math.abs((carrier.rotation ?? 0) - polarizationDeg);
    return dish.polarizationMismatchDb(this.config, carrier.polarization, skew, this.state.circularHandedness, carrier.rainXpdDb);
  }

  /** Feed loss plus ice, dB: between the aperture and the LNA, or the amplifier on transmit. */
  private lossAheadOfLnaDb(frequencyHz: number): number {
    return dish.feedLossDb(this.config, frequencyHz) + this.state.iceAccumulationDb;
  }

  pointingLossDb(offAxisDeg: number, frequencyHz = dish.dishReferenceHz(this.config), windDePointingDeg = 0): number {
    return this.pattern.peakGainDbi(frequencyHz) - this.pattern.gainDbi(dish.effectiveOffAxisDeg(this.config, offAxisDeg, windDePointingDeg), frequencyHz);
  }

  /** EIRP on boresight for `txPowerDbm` into the feed, dBW. */
  eirpDbw(txPowerDbm: number, frequencyHz: number): number {
    const txPowerDbw = txPowerDbm - 30;
    const antennaGainDbi = this.pattern.peakGainDbi(frequencyHz);
    const lossesDb = this.lossAheadOfLnaDb(frequencyHz);
    // rftk needs finite inputs; a dead transmitter keeps -Infinity
    return Number.isFinite(txPowerDbw) && Number.isFinite(antennaGainDbi) && lossesDb >= 0
      ? eirpDbw({ txPowerDbw, antennaGainDbi, lossesDb })
      : txPowerDbw + antennaGainDbi - lossesDb;
  }

  /**
   * System noise temperature at the LNA input. `weather` false leaves out rain; `sun`, `ice` and `aggregate` follow it
   * unless given.
   */
  systemNoise(input: AntennaNoiseInput, include: { weather?: boolean; sun?: boolean; ice?: boolean; aggregate?: boolean } = {}): SystemNoise {
    const { weather = true, sun = weather, ice = weather, aggregate = weather } = include;
    const frequencyHz = input.frequencyHz ?? dish.dishReferenceHz(this.config);
    const feedLossDb = dish.feedLossDb(this.config, frequencyHz) + (ice ? this.state.iceAccumulationDb : 0);
    const zenith = {
      frequencyHz,
      gasAttenuationDb: input.gasAttenuationDb,
      rainAttenuationDb: weather ? (input.rainAttenuationDb ?? 0) : 0,
      spilloverK: this.config.spilloverK ?? 5,
      feedLossDb,
      feedPhysicalK: this.config.feedPhysicalK ?? 290,
      receiverK: input.receiverK ?? noiseFigureToK(this.config.lnaNoiseFigureDb ?? 1),
    };
    const inputs = { ...zenith, spilloverK: zenith.spilloverK + this.lowElevationGroundK(zenith, input.elevationDeg) };
    const aggregateK = aggregate ? (input.aggregateK ?? 0) : 0;
    const withAggregate = (noise: SystemNoise): SystemNoise =>
      aggregateK > 0 ? { ...noise, antennaAtLnaK: noise.antennaAtLnaK + aggregateK, systemK: noise.systemK + aggregateK } : noise;
    const base = withAggregate(systemNoiseTemperature(inputs));
    const riseDb = sun ? this.state.skyNoiseRiseDb : 0;
    if (!(riseDb > 0)) return base;
    // The solar noise that causes this rise at the LNA input, put at the aperture so it passes the feed like sky noise
    const sunK = noiseRiseToK(base.systemK, riseDb) * dbToLinearPower(feedLossDb);
    return withAggregate(systemNoiseTemperature({ ...inputs, sunK }));
  }

  /**
   * Ground noise the antenna picks up at an elevation above what it picks up at the zenith, K at the aperture. The part of
   * the pattern that sees the ground does not see the sky.
   */
  private lowElevationGroundK(inputs: SystemNoiseInputs, elevationDeg: number | undefined): number {
    if (elevationDeg === undefined) return 0;
    let ground = this.groundAt.get(inputs.frequencyHz);
    if (!ground) {
      if (this.groundAt.size >= MAX_RING_FREQUENCIES) this.groundAt.clear();
      const { pattern } = this;
      const rings = patternRings((offAxisDeg) => pattern.groundNoiseGainDbi?.(offAxisDeg, inputs.frequencyHz) ?? pattern.gainDbi(offAxisDeg, inputs.frequencyHz));
      ground = { rings, zenith: groundFraction(rings, 90), elevationDeg: 90, aboveZenith: 0 };
      this.groundAt.set(inputs.frequencyHz, ground);
    }
    // A host asks for the noise many times in a step, and the dish has moved only between steps.
    if (ground.elevationDeg !== elevationDeg) {
      ground.elevationDeg = elevationDeg;
      ground.aboveZenith = Math.max(0, groundFraction(ground.rings, elevationDeg) - ground.zenith);
    }
    if (ground.aboveZenith === 0) return 0;
    const { skyK } = systemNoiseTemperature(inputs);
    return Math.max(0, ground.aboveZenith * (T0_K - skyK));
  }

  /** G/T at the LNA input under current conditions, dB/K. */
  gOverTDbPerK(input: AntennaNoiseInput): number {
    const frequencyHz = input.frequencyHz ?? dish.dishReferenceHz(this.config);
    const gainDbi = this.pattern.peakGainDbi(frequencyHz) - this.lossAheadOfLnaDb(frequencyHz);
    const systemTemperatureK = this.systemNoise(input).systemK;
    // rftk throws on a non-finite gain or a temperature that is not positive
    return Number.isFinite(gainDbi) && Number.isFinite(systemTemperatureK) && systemTemperatureK > 0
      ? gOverTDbPerK({ gainDbi, systemTemperatureK })
      : gainDbi - linearPowerToDb(systemTemperatureK);
  }

  /** Antenna noise, without the receiver, at the LNA input over a bandwidth, dBm. */
  antennaNoiseFloorDbm(input: AntennaNoiseInput, bandwidthHz: number): number {
    return thermalNoiseDbm(this.systemNoise(input).antennaAtLnaK, bandwidthHz);
  }

  /** C/N that rain and ice cost now, dB: their attenuation plus the noise they add. Sun transit is not weather. */
  weatherCnLossDb(input: AntennaNoiseInput): number {
    const clear = this.systemNoise(input, { weather: false, aggregate: true }).systemK;
    const wet = this.systemNoise(input, { sun: false }).systemK;
    return (input.carrierRainAttenuationDb ?? input.rainAttenuationDb ?? 0) + this.state.iceAccumulationDb + noiseRiseDb(clear, wet);
  }

  /** C/N that the rain alone costs now, dB. */
  rainCnLossDb(input: AntennaNoiseInput): number {
    const clear = this.systemNoise(input, { weather: false, aggregate: true }).systemK;
    const wet = this.systemNoise(input, { sun: false, ice: false }).systemK;
    return (input.carrierRainAttenuationDb ?? input.rainAttenuationDb ?? 0) + noiseRiseDb(clear, wet);
  }

  setCircularHandedness(handedness: dish.Handedness): void {
    this.state.circularHandedness = handedness;
  }

  conditions(): AntennaCondition[] {
    const found: AntennaCondition[] = [];
    if (!this.memory.isLive) return found;
    const { iceAccumulationDb, skyNoiseRiseDb } = this.state;
    const { polarizationDeg, outOfRangeHz } = this.memory;
    if (Math.abs(polarizationDeg) > SKEW_CONDITION_DEG) found.push({ code: 'antenna.polarization-skew', polarizationDeg });
    if (skyNoiseRiseDb > SUN_TRANSIT_CONDITION_DB) found.push({ code: 'antenna.sun-transit', riseDb: skyNoiseRiseDb });
    if (iceAccumulationDb > 0) found.push({ code: 'antenna.ice-on-feed', iceDb: iceAccumulationDb });
    if (outOfRangeHz !== null) found.push({ code: 'antenna.frequency-out-of-range', frequencyHz: outOfRangeHz });
    return found;
  }
}
