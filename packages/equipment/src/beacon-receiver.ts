import { interferencePowerInBandW } from 'rftk';
import { dbToLinearPower, linearPowerToDb } from './db';
import { usableBeaconCn } from './step-track';
import type { RfCarrier } from './units';

export interface BeaconReceiverInput {
  /** Carriers on the IF line the receiver is connected to. */
  carriers: readonly RfCarrier[];
  /** IF frequency the beacon is expected at, Hz. */
  tunedHz: number;
  /** The receiver looks for the beacon within this band around `tunedHz`, Hz. */
  searchBandwidthHz: number;
  /** Bandwidth it measures in, Hz. */
  trackingBandwidthHz: number;
  /** Noise on that line in the tracking bandwidth, dBm. */
  noiseDbm: number;
  /** The LNB is powered, so there is a line to measure. */
  isReceiverPowered: boolean;
}

export interface BeaconReading {
  /** dBm on the line. */
  powerDbm: number;
  /** Beacon over the noise and the other carriers in the tracking bandwidth, dB. */
  cnDb: number;
}

/** Measures the strongest carrier in the search band, as the tracking receiver of an antenna does. Null when there is no usable beacon. */
export function measureBeacon(input: BeaconReceiverInput): BeaconReading | null {
  const { carriers, tunedHz, searchBandwidthHz, trackingBandwidthHz, noiseDbm } = input;
  let beacon: RfCarrier | undefined;
  for (const c of carriers) {
    if (Math.abs(c.frequency - tunedHz) <= searchBandwidthHz / 2 && (!beacon || c.power > beacon.power)) beacon = c;
  }
  if (!beacon || beacon.power === Number.NEGATIVE_INFINITY) return null;

  const receiver = { centerHz: beacon.frequency, bandwidthHz: trackingBandwidthHz };
  let interferenceMw = 0;
  for (const c of carriers) {
    if (c === beacon || !(c.bandwidth >= 0)) continue;
    interferenceMw += interferencePowerInBandW({
      interfererPowerW: dbToLinearPower(c.power),
      interferer: { centerHz: c.frequency, bandwidthHz: c.bandwidth },
      receiver,
    });
  }
  const floorDbm = interferenceMw > 0 ? linearPowerToDb(dbToLinearPower(noiseDbm) + interferenceMw) : noiseDbm;
  const cnDb = usableBeaconCn(beacon.power - floorDbm, input.isReceiverPowered);
  return cnDb === null ? null : { powerDbm: beacon.power, cnDb };
}
