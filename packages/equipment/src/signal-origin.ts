/** Stages a carrier can have passed, in signal order. Numeric values are stored in recordings, so do not reorder. */
export enum SignalOrigin {
  TRANSMITTER,
  BUC,
  HIGH_POWER_AMPLIFIER,
  OMT_TX,
  ANTENNA_TX,
  SATELLITE_RX,
  SATELLITE_TX,
  ANTENNA_RX,
  OMT_RX,
  LOW_NOISE_AMPLIFIER,
  LOW_NOISE_BLOCK,
  AGC,
  NOTCH_FILTER,
  IF_FILTER_BANK,
}
