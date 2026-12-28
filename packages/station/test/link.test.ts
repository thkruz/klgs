import { SignalOrigin } from '@klgs/equipment';
import { expect, it } from 'vitest';
import { downlinkReading, linkCarrier } from '../src/link';

it('subtracts the decoder requirement from the received energy per bit', () => {
  const channel = { frequencyHz: 2.2e9, bitRateBps: 1e6, requiredEbN0Db: 5 };
  const reading = downlinkReading(-110, 290, channel);
  expect(reading.ebN0Db).toBeCloseTo(3.98, 1);
  expect(reading.marginDb).toBeCloseTo(-1.02, 1);
});

it('preserves the carrier identity and uses the station modulation and coding', () => {
  expect(linkCarrier('downlink', 2.2e9, -110, SignalOrigin.SATELLITE_RX, 'RHCP')).toEqual({
    signalId: 'downlink', frequency: 2.2e9, power: -110, bandwidth: 1e6,
    modulation: 'QPSK', fec: '1/2', polarization: 'RHCP', isDegraded: false, origin: SignalOrigin.SATELLITE_RX,
  });
});
