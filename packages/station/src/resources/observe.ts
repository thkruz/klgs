import type { GroundStation } from '../ground-station';
import type { StationObservation } from './types';

/** Copies what the operator's views of the station show. It changes nothing. */
export function observeStation(station: Pick<GroundStation, 'receiveView' | 'equipmentView'>): StationObservation {
  const { transmit, power, dish } = station.equipmentView();
  return { receive: station.receiveView(), equipment: { transmit, power, dish } };
}
