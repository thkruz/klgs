import { LOAD_OFF, STOW_INHIBIT } from '../types';
import type { ResourceStat, ResourceType, ResourceView, StationObservation } from './types';

/** An operator shed the load that feeds the function's devices: it is off on purpose, whatever else is wrong. */
const isShed = (conditions: string[]) => conditions.includes(LOAD_OFF);
/** Conditions of the control unit that stop the dish. */
const DISH_FAULTS = ['pedestal.acu-fault', 'pedestal.azimuth-limit'];

function antenna({ equipment: { power, dish } }: StationObservation): ResourceStat {
  if (isShed(dish.conditions)) return 'halted';
  if (!power.equipmentPowered || dish.conditions.some((c) => DISH_FAULTS.includes(c))) return 'interrupted';
  if (dish.mode !== 'track') return 'halted';
  // The view has no lock reading, and `moving` stays true in a pass: only a control unit that starts up is not tracking yet.
  return dish.conditions.includes('pedestal.not-operational') ? 'configured' : 'operational';
}

function transmit({ equipment: { transmit: { converter, amplifier, conditions } } }: StationObservation): ResourceStat {
  const units = [converter, amplifier];
  if (isShed(conditions)) return 'halted';
  if (units.some((u) => u.switchedOn && !u.powered)) return 'interrupted';
  if (units.some((u) => !u.switchedOn)) return 'halted';
  // The trip takes the output off, so without this it would read as ready.
  if (conditions.includes('hpa.high-power-trip')) return 'interrupted';
  if (converter.muted || !converter.referenceLocked || !amplifier.outputEnabled || conditions.includes(STOW_INHIBIT)) return 'configured';
  return amplifier.outputDbm === null ? 'interrupted' : 'operational';
}

function receive({ receive: { lnb, lnaInputDbm, conditions } }: StationObservation): ResourceStat {
  if (isShed(conditions)) return 'halted';
  if (!lnb.powered) return 'interrupted';
  return lnaInputDbm === null ? 'configured' : 'operational';
}

function reference({ receive: { gpsdo }, equipment: { power } }: StationObservation): ResourceStat {
  if (!power.equipmentPowered) return 'interrupted';
  if (gpsdo.warmingUp) return 'halted';
  // Not locked after warm-up is holdover or acquiring: the 10 MHz is there, but not disciplined.
  return gpsdo.locked ? 'operational' : 'configured';
}

function sitePower({ equipment: { power } }: StationObservation): ResourceStat {
  return power.equipmentPowered ? 'operational' : 'interrupted';
}

/** The station's functions as the operator's views show them. */
export function readResources(seen: StationObservation): ResourceView[] {
  const isReference = (code: string) => code.startsWith('gpsdo.');
  // The station has one of each.
  const view = (type: ResourceType, stat: ResourceStat, conditions: string[], realizedBy: string[]): ResourceView =>
    ({ name: { type, instance: 1 }, stat, conditions, realizedBy });
  return [
    view('Antenna', antenna(seen), [...seen.equipment.dish.conditions], ['dish', 'pedestal']),
    view('Ccsds401SpaceLinkCarrierXmit', transmit(seen), [...seen.equipment.transmit.conditions], ['buc', 'hpa']),
    view('Ccsds401SpaceLinkCarrierRcpt', receive(seen), seen.receive.conditions.filter((c) => !isReference(c)),
      ['lnb', 'filter', 'notchFilter', 'agc', 'coupler']),
    view('klgsFreqReference', reference(seen), seen.receive.conditions.filter(isReference), ['gpsdo']),
    view('klgsSitePower', sitePower(seen), [], ['sitePower']),
  ];
}
