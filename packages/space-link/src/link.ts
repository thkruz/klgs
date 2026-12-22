import { offAxisDeg, separationDeg } from './geometry';
import type { LinkGeometry, Pointing } from './geometry';
import type { CraftRadio, GroundRadio } from './radio';
import { apertureGainDbi, carrierToNoiseDensityDbHz, dishPointingLossDb, ebN0Db, freeSpacePathLossDb, halfPowerBeamwidthDeg, wattsToDbw } from 'rftk';
import { cosinePatternGainDbi } from './rf';

/** One direction of the link. */
export interface Direction {
  /** Signal power at the receiver's reference point: the LNA input on the ground, the receiver input on the craft. */
  carrierDbw: number;
  cn0DbHz: number;
  ebN0Db: number;
  /** Eb/N0 above what the decoder needs. */
  marginDb: number;
}

export interface LinkState {
  /** The Earth is not in the way. Without it both directions are null. */
  visible: boolean;
  /** Null when no signal can pass, also when the ground equipment is off. */
  down: Direction | null;
  up: Direction | null;
  /** Offset of the received downlink frequency. */
  dopplerHz: number;
  pointingErrorDeg: number;
  /** Best antenna of the craft for this direction: its index, the angle off its beam and its gain at the downlink. */
  antenna: { index: number; offAxisDeg: number; gainDbi: number };
}

/** Beamwidth of a dish = 70 wavelengths over its diameter, in degrees: the usual rule, and the one rftk has a source for. */
const BEAMWIDTH_K_DEG = 70;

/** One direction from the carrier power at the receiver's reference point and the noise temperature there. */
export function directionBudget(carrierDbw: number, systemTemperatureK: number, channel: { bitRateBps: number; requiredEbN0Db: number }): Direction {
  const cn0DbHz = carrierToNoiseDensityDbHz({ carrierDbw, systemTemperatureK });
  const eb = ebN0Db({ cn0DbHz, bitRateBps: channel.bitRateBps });
  return { carrierDbw, cn0DbHz, ebN0Db: eb, marginDb: eb - channel.requiredEbN0Db };
}

/** Link budget in both directions for one moment. The receivers are assumed to follow the Doppler shift. */
export function linkState(craft: CraftRadio, ground: GroundRadio, g: LinkGeometry, dish: Pointing): LinkState {
  const antenna = craft.antennas
    .map((a, index) => { const off = offAxisDeg(a.boresight, g.toStationBody); return { index, offAxisDeg: off, gainDbi: cosinePatternGainDbi({ ...a, offAxisDeg: off }) }; })
    .reduce((best, a) => (a.gainDbi > best.gainDbi ? a : best));
  const pointingErrorDeg = separationDeg(dish, g);
  const visible = g.elDeg > 0;
  const dishGain = (frequencyHz: number) => {
    const { diameterM } = ground.dish; const peakGainDbi = apertureGainDbi({ ...ground.dish, frequencyHz });
    const beamwidthDeg = halfPowerBeamwidthDeg({ diameterM, frequencyHz, kFactorDeg: BEAMWIDTH_K_DEG });
    return peakGainDbi - dishPointingLossDb({ peakGainDbi, pointingErrorDeg, beamwidthDeg, diameterM, frequencyHz });
  };
  const budget = (sentDbw: number, gainsDb: number, systemTemperatureK: number, ch: { frequencyHz: number; bitRateBps: number; requiredEbN0Db: number }): Direction => {
    const carrierDbw = sentDbw + gainsDb - freeSpacePathLossDb({ distanceM: g.rangeKm * 1000, frequencyHz: ch.frequencyHz }) - ground.pathExtraLossDb - craft.lineLossDb;
    return directionBudget(carrierDbw, systemTemperatureK, ch);
  };
  const { receive, transmit } = ground;
  return {
    visible, pointingErrorDeg, antenna, dopplerHz: craft.downlink.frequencyHz * (g.dopplerFactor - 1),
    down: visible && receive ? budget(wattsToDbw(craft.downlink.powerW), antenna.gainDbi + dishGain(craft.downlink.frequencyHz) - receive.feedLossDb, receive.systemTemperatureK, craft.downlink) : null,
    up: visible && transmit ? budget(wattsToDbw(transmit.powerAtFeedW), antenna.gainDbi + dishGain(craft.uplink.frequencyHz), craft.uplink.systemTemperatureK, craft.uplink) : null,
  };
}
