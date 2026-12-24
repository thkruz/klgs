import type { Polarization, RepeaterChannel, RepeaterSatellite } from '@klgs/space-link';
import type { FindingCode } from './codes';

export const FORMAT = 'klgs-spectrum-plan/1';

/** Gain in dBi of a dish toward a direction off its axis. */
export type OffAxisGain = (offAxisDeg: number, frequencyHz: number) => number;

/** One dish on the ground. A station with two dishes is two of these. */
export interface Dish {
  id: string;
  latDeg: number;
  lonDeg: number;
  altM: number;
  diameterM: number;
  transmitGainDbi: number;
  receiveGainDbi: number;
  /** Noise temperature of the receiving system, at the antenna. */
  systemTemperatureK: number;
  /** `itu-r-f.699-9`, or the pattern of the simulated dish. */
  pattern: 'itu-r-f.699-9' | OffAxisGain;
  /** Isolation from the opposite polarization on the axis, dB. Null: not known. */
  crossPolarIsolationDb: number | null;
  /** The same toward another satellite. 0 gives the opposite polarization no credit there. */
  offAxisCrossPolarIsolationDb: number;
}

/** A carrier that starts or ends at the satellite: a beacon, telemetry or commands. */
export interface OwnCarrier {
  id: string;
  direction: 'up' | 'down';
  /** Fixed, or null to have it assigned inside `betweenHz`. */
  frequencyHz: number | null;
  betweenHz: [number, number] | null;
  /** All that it occupies, with its guard band. */
  bandwidthHz: number;
  polarization: Polarization | null;
  eirpDbw: number;
  /** The dish that sends it. Null for `down`. */
  dish: string | null;
}

export interface Satellite {
  id: string;
  /** Null for a satellite that moves in the sky. */
  lonDeg: number | null;
  repeater: RepeaterSatellite | null;
  ownCarriers: OwnCarrier[];
  /** It follows no coordination: nothing is placed around it, and its interference is no fault of the plan. */
  uncoordinated: boolean;
}

/** A carrier through a channel of a repeater. */
export interface Carrier {
  id: string;
  satellite: string;
  channel: string;
  /** All that it occupies, with its guard band. Also its noise bandwidth. */
  bandwidthHz: number;
  sendingDish: string | null;
  receivingDish: string | null;
  uplinkEirpDbw: number;
  /** Losses on the way apart from free space, such as rain. */
  uplinkLossDb: number;
  downlinkLossDb: number;
  /** The least C/(N+I) that its modem needs, dB. Null: not checked. */
  requiredCniDb: number | null;
  /** A fixed center frequency at the satellite's receiver or transmitter. At most one is not null. */
  uplinkHz: number | null;
  downlinkHz: number | null;
}

/** Two geostationary networks have to coordinate if their bands overlap here and they are this close, or closer. */
export interface CoordinationArc { lowHz: number; highHz: number; arcDeg: number }

/** The rules to check against. They have no default values. */
export interface Limits {
  coordinationArcs: CoordinationArc[];
  /** Outside those arcs, and in other bands: the noise rise from one network that asks for coordination, percent. */
  noiseRisePercent: number | null;
  /** Satellites this close in longitude count as one position that no dish separates. */
  coLocatedDeg: number;
}

export interface SpectrumPlanInput {
  satellites: Satellite[];
  dishes: Dish[];
  carriers: Carrier[];
  /** Pairs of satellites, one or both moving, that one dish can have in its beam at the same time. */
  simultaneous: [string, string][];
  limits: Limits;
}

export interface Assignment {
  /** That of the carrier, or `satellite:id` for an own carrier. */
  id: string;
  satellite: string;
  channel: string | null;
  uplinkHz: number | null;
  downlinkHz: number | null;
  bandwidthHz: number;
  /** Given by the caller. */
  fixed: boolean;
  /** Without uncoordinated satellites. Null if not calculated. */
  cniDb: number | null;
}

/** A change that was tried and removes the finding without causing a new one. */
export type Fix =
  | { kind: 'move'; id: string; channel: string | null; uplinkHz: number | null; downlinkHz: number | null }
  | { kind: 'raise-power'; id: string; byDb: number }
  | { kind: 'move-satellite'; satellite: string; toLonDeg: number };

/** `damage`: from an uncoordinated satellite. `not-checked`: something that the check needs was not given. */
export type Severity = 'error' | 'damage' | 'coordinate' | 'not-checked';

export interface Finding {
  code: FindingCode;
  severity: Severity;
  satellites: string[];
  /** Ids as in `Assignment`. */
  carriers: string[];
  values: Record<string, string | number | boolean | null>;
  fix: Fix | null;
}

export interface SpectrumPlan { assignments: Assignment[]; findings: Finding[] }

export type { Polarization, RepeaterChannel };
