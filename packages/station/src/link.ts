import { SignalOrigin } from '@klgs/equipment';
import type { RfCarrier } from '@klgs/equipment';
import { carrierToNoiseDensityDbHz, ebN0Db } from 'rftk';

/** What a decoder needs of a channel. */
export interface Channel {
  frequencyHz: number;
  bitRateBps: number;
  requiredEbN0Db: number;
}

/** The received downlink. */
export interface DownlinkReading {
  /** Signal power at the LNA input. */
  carrierDbm: number;
  systemTemperatureK: number;
  cn0DbHz: number;
  ebN0Db: number;
  /** Eb/N0 above what the decoder needs. */
  marginDb: number;
}

export function downlinkReading(carrierDbm: number, systemTemperatureK: number, channel: Channel): DownlinkReading {
  const cn0DbHz = carrierToNoiseDensityDbHz({ carrierDbw: carrierDbm - 30, systemTemperatureK });
  const eb = ebN0Db({ cn0DbHz, bitRateBps: channel.bitRateBps });
  return { carrierDbm, systemTemperatureK, cn0DbHz, ebN0Db: eb, marginDb: eb - channel.requiredEbN0Db };
}

/** A carrier of the station's link. Its width is not modeled: 1 MHz sits well inside every filter, and no level depends on it. */
export const linkCarrier = (signalId: string, frequencyHz: number, powerDbm: number, origin: SignalOrigin, polarization: RfCarrier['polarization']): RfCarrier => ({
  signalId, frequency: frequencyHz as RfCarrier['frequency'], power: powerDbm as RfCarrier['power'],
  bandwidth: 1e6 as RfCarrier['bandwidth'], modulation: 'QPSK', fec: '1/2', polarization, isDegraded: false, origin,
});
