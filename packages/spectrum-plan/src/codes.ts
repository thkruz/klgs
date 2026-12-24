import type { Severity } from './types';

/** Every code `planSpectrum` can return, with its severity and meaning. Findings come in this order. */
export const CODES = {
  'channel-overlap': ['error', 'Two channels of one satellite use the same frequencies on the same side in the same polarization.'],
  'outside-channel': ['error', 'A fixed frequency puts a carrier partly or fully outside its channel.'],
  'carrier-overlap': ['error', 'Two carriers use the same frequencies in the same polarization, on one satellite or on satellites that no dish separates.'],
  'no-free-slot': ['error', 'A channel or band has no room left for a carrier. It gets no assignment.'],
  'below-horizon': ['error', 'A dish cannot see the satellite of its carrier.'],
  'quality-below-required': ['error', 'A carrier has less C/(N+I) than it needs, without counting uncoordinated satellites.'],
  'uncoordinated-interference': ['damage', 'An uncoordinated satellite lowers the C/(N+I) of a carrier. `values.stillWorks` says whether it still has what it needs.'],
  'within-coordination-arc': ['coordinate', 'Two networks share frequencies and are inside the coordination arc of that band.'],
  'noise-rise-above-limit': ['coordinate', 'Two networks share frequencies outside the arc, and one raises the noise of the other by more than the limit.'],
  'coordination-not-checked': ['not-checked', 'Two networks share frequencies, and no limit was given for that band or no noise rise could be calculated.'],
  'quality-not-calculated': ['not-checked', 'The C/(N+I) of a carrier was not compared with a need. `values.reason` says why.'],
  'uncoordinated-not-calculated': ['not-checked', 'A carrier of an uncoordinated satellite uses frequencies of the plan, and its interference is left out, fully or for the uplink. `values.reason` says why.'],
  'isolation-not-known': ['not-checked', 'Interference from the opposite polarization or from another beam is left out, because its isolation was not given.'],
} as const satisfies Record<string, readonly [Severity, string]>;

export type FindingCode = keyof typeof CODES;
