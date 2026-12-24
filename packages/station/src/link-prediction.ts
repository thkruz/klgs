import { Antenna, SignalOrigin, randomStreams } from '@klgs/equipment';
import { PathEnvironment } from '@klgs/rf-environment';
import { wattsToDbw } from 'rftk';
import { StationFrontEnd } from './front-end';
import type { GroundStationConfig } from './ground-station';
import { downlinkReading, linkCarrier } from './link';
import type { Channel } from './link';

/** The published radio of a spacecraft, as far as a link budget needs it. */
export interface PredictedRadio {
  downlink: Channel & { powerW: number };
  uplink: Channel & { systemTemperatureK: number };
  /** Between the transmitter output or the receiver input and the antennas. */
  lineLossDb: number;
}

/** Where the ground expects the spacecraft, and the gain its antennas have toward the station at the assumed attitude. */
export interface PredictedLook { azDeg: number; elDeg: number; rangeKm: number; craftGainDbi: number }

export interface PredictedMargins {
  utcMs: number;
  elevationDeg: number;
  rangeKm: number;
  /** Eb/N0 above what the decoder needs. Null below the horizon. */
  downMarginDb: number | null;
  upMarginDb: number | null;
}

/** The body axes the prediction assumes: the ground does not know the attitude. */
export interface AssumedAttitude {
  pointing: 'nadir';
  /** Body axis toward the center of the Earth. */
  nadirAxis: [number, number, number];
  /** Body axis toward the direction of flight. */
  forwardAxis: [number, number, number];
}

/** The margins the ground expects over one pass. */
export interface LinkPrediction {
  assumption: AssumedAttitude;
  pass: { aosMs: number; losMs: number; maxElevationDeg: number };
  stepS: number;
  /** The rate the downlink margin holds for. Another rate moves it by the ratio of the two. */
  bitRateBps: number;
  points: PredictedMargins[];
}

/**
 * What a station in good order and clear sky should measure: no fault, rain, fading or pointing error. Its losses, noise
 * and transmit power come from the same models and configuration as the simulated station.
 */
export function linkPredictor(config: Readonly<GroundStationConfig>, radio: PredictedRadio, look: (utcMs: number) => PredictedLook): (utcMs: number) => PredictedMargins {
  const { fading: _fading, ...path } = config.path;
  const ctx = { clock: { runMs: () => 0, nowMs: () => 0 }, random: randomStreams(1) };
  const environment = new PathEnvironment(ctx, path);
  const antenna = new Antenna(ctx, config.dish);
  const front = new StationFrontEnd(ctx, config.receive, config.transmit);
  front.start({ uplinkHz: radio.uplink.frequencyHz, isPlantPowered: true });
  const { receiverK } = front;
  antenna.update({ isLive: true, isLoopback: false, polarizationDeg: 0, windDePointingDeg: 0, rxArrivals: [], txCarriers: front.transmitted });
  const sent = antenna.txOutputs;
  const { downlink, uplink, lineLossDb } = radio;

  return (utcMs) => {
    const { azDeg, elDeg, rangeKm, craftGainDbi } = look(utcMs);
    const margins: PredictedMargins = { utcMs, elevationDeg: elDeg, rangeKm, downMarginDb: null, upMarginDb: null };
    if (!(elDeg > 0)) return margins;
    const direction = { azDeg, elDeg };
    // The Doppler shift moves no level by a visible amount, and the receivers follow it.
    const target = { id: 'craft', direction, rangeKm, dopplerFactor: 1 };
    const craftDb = craftGainDbi - lineLossDb;
    const carrier = linkCarrier('downlink', downlink.frequencyHz, wattsToDbw(downlink.powerW) + 30 + craftDb, SignalOrigin.SATELLITE_RX, config.receive.polarization);
    environment.update({ rainRateMmH: 0, sources: [{ ...target, kind: 'space', carriers: [carrier] }] });
    const [arrival] = environment.arrivals;
    if (arrival && receiverK !== null) {
      const received = antenna.receive({ carrier: arrival.carrier, offAxisDeg: 0 }, { polarizationDeg: 0, windDePointingDeg: 0 });
      const systemK = antenna.systemNoise({ ...environment.noiseInput(direction, downlink.frequencyHz), receiverK }).systemK;
      margins.downMarginDb = downlinkReading(received.power, systemK, downlink).marginDb;
    }
    const [reached] = environment.uplink(sent, { ...target, pointingLossDb: () => 0 });
    // The same formulas as the downlink, at the spacecraft's receiver.
    if (reached) margins.upMarginDb = downlinkReading(reached.power + craftDb, uplink.systemTemperatureK, uplink).marginDb;
    return margins;
  };
}

/** Both margins every `stepS` seconds from the start of a pass, and at its end. */
export function predictPass(at: (utcMs: number) => PredictedMargins, pass: { aosMs: number; losMs: number }, stepS: number): PredictedMargins[] {
  if (!(stepS > 0)) throw new RangeError('the step is more than 0 s');
  const points: PredictedMargins[] = [];
  for (let t = pass.aosMs; t < pass.losMs; t += stepS * 1000) points.push(at(t));
  points.push(at(pass.losMs));
  return points;
}
