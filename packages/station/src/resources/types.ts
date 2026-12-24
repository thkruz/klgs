/**
 * Station functions, following the CCSDS Functional Resource Model (901.3-M-1). Types and constants only, so a
 * browser can import this file. The README lists where it departs from the model.
 */
import type { ReceiveChainView, StationEquipmentView } from '../types';

/** Registry names. Those that start with `klgs` are our own and are not registered with anyone. */
export const RESOURCE_TYPES = [
  'Antenna', 'Ccsds401SpaceLinkCarrierXmit', 'Ccsds401SpaceLinkCarrierRcpt', 'klgsFreqReference', 'klgsSitePower',
] as const;
export type ResourceType = (typeof RESOURCE_TYPES)[number];

export const RESOURCE_STATS = ['configured', 'operational', 'interrupted', 'halted'] as const;
export type ResourceStat = (typeof RESOURCE_STATS)[number];

/** Numbers start at 1 and count per station and per type. */
export interface ResourceName {
  type: ResourceType;
  instance: number;
}

export interface ResourceView {
  name: ResourceName;
  stat: ResourceStat;
  /** The units' own condition codes, as the operator's view shows them, such as `hpa.overdrive`. */
  conditions: string[];
  /** Ids of the units that do the function, such as `buc` and `hpa`. */
  realizedBy: string[];
}

/** What the operator's views show. It has no field for the truth. */
export interface StationObservation {
  receive: ReceiveChainView;
  equipment: Pick<StationEquipmentView, 'transmit' | 'power' | 'dish'>;
}

export interface ResourceTimes {
  runMs: number;
  utcMs: number;
}

export interface ResourceEvent extends ResourceTimes {
  name: ResourceName;
  event: 'statusChange';
  /** The new status. */
  value: ResourceStat;
}
