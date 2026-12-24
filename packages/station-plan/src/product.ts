import type { Product } from '@klgs/equipment/receivers/product';
import { readStationPlan } from './read';
import type { Model } from './types';

/** The product as a model of a station plan. */
export function stationModel(product: Product): Model {
  const plan = readStationPlan({ format: 'klgs-station-plan/1', station: product.id, models: { [product.id]: product.model }, units: [], links: [], open: [], feeds: [], redundancy: [], requiredLinks: [] });
  return plan.models[product.id]!;
}
