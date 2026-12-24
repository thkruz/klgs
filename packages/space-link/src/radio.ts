export interface CraftAntenna {
  /** Unit vector in body axes. */
  boresight: [number, number, number];
  peakGainDbi: number;
  /** Full width at half power. */
  beamwidthDeg: number;
  floorGainDbi: number;
}

/** What a simulated craft declares in its hello (PROTOCOL.md, `craft.radio`). */
export interface CraftRadio {
  /** Power at the transmitter output. `lowBitRateBps` and `relayBitRateBps`: the slower rates the crew can choose, if the craft has them. */
  downlink: { frequencyHz: number; powerW: number; bitRateBps: number; lowBitRateBps?: number; relayBitRateBps?: number; requiredEbN0Db: number };
  /** System noise temperature at the receiver input. */
  uplink: { frequencyHz: number; systemTemperatureK: number; bitRateBps: number; requiredEbN0Db: number };
  /** Between the transmitter output or the receiver input and the antennas. */
  lineLossDb: number;
  antennas: CraftAntenna[];
}

/**
 * The ground side of the link, one set of numbers per moment: equipment models may hand in new values at every call.
 * Each gain and loss belongs to exactly one field, and the pointing error is not among them, because it follows from
 * where the dish points (`Pointing`).
 */
export interface GroundRadio {
  dish: { diameterM: number; efficiency: number };
  /** Null while nothing can receive. */
  receive: {
    /** Referred to the LNA input. It covers everything after that point, so do not charge those losses again. */
    systemTemperatureK: number;
    /** Between the dish feed and the LNA input. */
    feedLossDb: number;
  } | null;
  /** Null while nothing can transmit. Power at the feed input, after the amplifier and all losses behind it. */
  transmit: { powerAtFeedW: number } | null;
  /** Gases and polarization mismatch, in each direction. */
  pathExtraLossDb: number;
}

/** Assumed values of the first station, an S-band dish for low orbits. None of them comes from real equipment. */
export const DEFAULT_GROUND_RADIO: GroundRadio = {
  dish: { diameterM: 3.7, efficiency: 0.55 },
  receive: { systemTemperatureK: 150, feedLossDb: 0.5 },
  transmit: { powerAtFeedW: 10 },
  pathExtraLossDb: 1,
};

/** The craft's true state (PROTOCOL.md, `sim_state`). Inertial axes, equator and equinox of date. */
export interface CraftState {
  utcMs: number;
  /** Mission seconds per real second. */
  rate: number;
  linkMode: 'MISSION' | 'ENGINEERING';
  transmitting: boolean;
  rKm: [number, number, number];
  vKmS: [number, number, number];
  /** Body to inertial, x y z w. */
  q: [number, number, number, number];
  /** The downlink rate in use; absent while it is the usual rate of the hello. */
  downlinkBitRateBps?: number;
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const above = (v: unknown): v is number => finite(v) && v > 0;
const list = (v: unknown, n: number): boolean => Array.isArray(v) && v.length === n && v.every(finite);

/** Carriers a craft may declare, Hz: from VHF to Ka band and a little more. The dish and path models do not hold far outside it. */
const carrierHz = (v: unknown): v is number => finite(v) && v >= 100e6 && v <= 50e9;

/** The radio of a hello's `craft` object, or null when there is none or it makes no sense. */
export function parseCraftRadio(v: any): CraftRadio | null {
  const d = v?.downlink; const u = v?.uplink;
  if (!carrierHz(d?.frequencyHz) || !above(d.powerW) || !above(d.bitRateBps) || !finite(d.requiredEbN0Db) || [d.lowBitRateBps, d.relayBitRateBps].some((rate) => rate !== undefined && !above(rate))) return null;
  if (!carrierHz(u?.frequencyHz) || !above(u.systemTemperatureK) || !above(u.bitRateBps) || !finite(u.requiredEbN0Db)) return null;
  if (!finite(v.lineLossDb) || v.lineLossDb < 0 || !Array.isArray(v.antennas) || v.antennas.length === 0 || v.antennas.length > 16) return null;
  for (const a of v.antennas) {
    if (!list(a?.boresight, 3) || Math.abs(Math.hypot(...(a.boresight as number[])) - 1) > 1e-3) return null;
    if (!finite(a.peakGainDbi) || !finite(a.floorGainDbi) || !finite(a.beamwidthDeg) || a.beamwidthDeg < 0.01 || a.beamwidthDeg >= 180) return null;
  }
  return v as CraftRadio;
}

/** A `sim_state` message, or null when it makes no sense. */
export function parseCraftState(m: any): CraftState | null {
  if (!finite(m?.utcMs) || Math.abs(m.utcMs) > 8.64e15 || !above(m.rate) || typeof m.transmitting !== 'boolean') return null;
  if (m.downlinkBitRateBps !== undefined && !above(m.downlinkBitRateBps)) return null;
  if (m.linkMode !== 'MISSION' && m.linkMode !== 'ENGINEERING') return null;
  if (!list(m.rKm, 3) || !list(m.vKmS, 3) || !list(m.q, 4) || Math.hypot(...(m.rKm as number[])) < 6000 || Math.abs(Math.hypot(...(m.q as number[])) - 1) > 1e-2) return null;
  return { utcMs: m.utcMs, rate: m.rate, linkMode: m.linkMode, transmitting: m.transmitting, rKm: m.rKm, vKmS: m.vKmS, q: m.q, ...(m.downlinkBitRateBps !== undefined && { downlinkBitRateBps: m.downlinkBitRateBps }) };
}
