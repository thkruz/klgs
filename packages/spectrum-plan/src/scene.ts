import type { Polarization, RepeaterChannel } from '@klgs/space-link';
import type { Carrier, Dish, OwnCarrier, Satellite, SpectrumPlanInput } from './types';

export type Direction = 'up' | 'down';
export const DIRECTIONS: readonly Direction[] = ['up', 'down'];

/** Where a carrier can go. Its place is one offset from the center, which gives both frequencies. */
export interface Slot {
  channel: RepeaterChannel | null;
  center: Record<Direction, number | null>;
  widthHz: number;
  /** Direction of `down` against the offset. */
  sign: 1 | -1;
  side: Record<Direction, string | null>;
  polarization: Record<Direction, Polarization | null>;
}

/** A carrier of a channel or of the satellite itself, before it has a frequency. */
export interface Item {
  id: string;
  satellite: Satellite;
  slot: Slot;
  bandwidthHz: number;
  /** Offset that the caller fixed. */
  fixedHz: number | null;
  carrier: Carrier | null;
  own: OwnCarrier | null;
}

export interface Placed extends Item { offsetHz: number }

/** The satellites and dishes of a plan, with the positions of the satellites, which a suggested fix can change. */
export interface Scene {
  dishes: ReadonlyMap<string, Dish>;
  lonDeg: ReadonlyMap<string, number | null>;
  simultaneous: ReadonlySet<string>;
  coLocatedDeg: number;
}

const pairKey = (a: string, b: string): string => (a < b ? `${a}:${b}` : `${b}:${a}`);

export function sceneOf(plan: SpectrumPlanInput): Scene {
  return {
    dishes: new Map(plan.dishes.map((d) => [d.id, d])), lonDeg: new Map(plan.satellites.map((s) => [s.id, s.lonDeg])),
    simultaneous: new Set(plan.simultaneous.map(([a, b]) => pairKey(a, b))), coLocatedDeg: plan.limits.coLocatedDeg,
  };
}

export function channelSlot(c: RepeaterChannel): Slot {
  return {
    channel: c, center: { up: c.receiveHz, down: c.sendHz }, widthHz: c.bandwidthHz, sign: c.inverted ? -1 : 1,
    side: { up: c.from, down: c.to }, polarization: { up: c.receivePolarization, down: c.sendPolarization },
  };
}

function ownSlot(c: OwnCarrier): Slot {
  const [low, high] = c.betweenHz ?? [c.frequencyHz! - c.bandwidthHz / 2, c.frequencyHz! + c.bandwidthHz / 2];
  const only = <T>(v: T): Record<Direction, T | null> => ({ up: c.direction === 'up' ? v : null, down: c.direction === 'down' ? v : null });
  return { channel: null, center: only((low + high) / 2), widthHz: high - low, sign: 1, side: { up: null, down: null }, polarization: only(c.polarization) };
}

/** All carriers, satellite by satellite, so that a satellite at the end of the list does not come before others. */
export function itemsOf(plan: SpectrumPlanInput): Item[] {
  return plan.satellites.flatMap((satellite) => [
    ...satellite.ownCarriers.map((own): Item => ({
      id: `${satellite.id}:${own.id}`, satellite, slot: ownSlot(own), bandwidthHz: own.bandwidthHz, fixedHz: own.frequencyHz === null ? null : 0, carrier: null, own,
    })),
    ...plan.carriers.filter((c) => c.satellite === satellite.id).map((carrier): Item => {
      const slot = channelSlot(satellite.repeater!.channels.find((c) => c.id === carrier.channel)!);
      const fixedHz = carrier.uplinkHz !== null ? carrier.uplinkHz - slot.center.up! : carrier.downlinkHz !== null ? (carrier.downlinkHz - slot.center.down!) * slot.sign : null;
      return { id: carrier.id, satellite, slot, bandwidthHz: carrier.bandwidthHz, fixedHz, carrier, own: null };
    }),
  ]);
}

export function centerOf(p: Placed, d: Direction): number | null {
  const c = p.slot.center[d];
  return c === null ? null : c + p.offsetHz * (d === 'up' ? 1 : p.slot.sign);
}

export interface Band { lowHz: number; highHz: number }
export const bandAround = (centerHz: number | null, widthHz: number): Band | null => (centerHz === null ? null : { lowHz: centerHz - widthHz / 2, highHz: centerHz + widthHz / 2 });
export const bandOf = (p: Placed, d: Direction): Band | null => bandAround(centerOf(p, d), p.bandwidthHz);

/** Bands that touch can overlap by a rounding error, Hz. */
export const ROUNDING_HZ = 1e-3;

/** Whether all of a carrier is inside its slot at this offset. */
export const fits = (i: Item, offsetHz: number): boolean => Math.abs(offsetHz) + i.bandwidthHz / 2 <= i.slot.widthHz / 2 + ROUNDING_HZ;

/** The part that two bands share, or null. */
export function shared(a: Band | null, b: Band | null): Band | null {
  if (!a || !b) return null;
  const lowHz = Math.max(a.lowHz, b.lowHz), highHz = Math.min(a.highHz, b.highHz);
  return highHz - lowHz > ROUNDING_HZ ? { lowHz, highHz } : null;
}

const OPPOSITE: Record<Polarization, Polarization> = { H: 'V', V: 'H', RHCP: 'LHCP', LHCP: 'RHCP' };
/** Whether the polarizations are opposite ones. Others, and unknown ones, count as the same. */
export const isOpposite = (a: Polarization | null, b: Polarization | null): boolean => a !== null && b === OPPOSITE[a];

/** Whether two satellites are one for every dish, because they are at one position or cross one beam together. */
export function isInseparable(scene: Scene, a: string, b: string): boolean {
  if (a === b || scene.simultaneous.has(pairKey(a, b))) return true;
  const x = scene.lonDeg.get(a) ?? null, y = scene.lonDeg.get(b) ?? null;
  return x !== null && y !== null && arcDeg(x, y) <= scene.coLocatedDeg;
}

/** Difference of two longitudes, 0 to 180. */
export function arcDeg(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/** Whether two carriers are on different beams of one satellite, whose isolation the format does not describe. */
export const isOtherBeam = (a: Item, b: Item, d: Direction): boolean =>
  a.satellite.id === b.satellite.id && a.slot.side[d] !== null && b.slot.side[d] !== null && a.slot.side[d] !== b.slot.side[d];

/** Frequencies that two carriers must not share and do. */
export function conflict(scene: Scene, a: Placed, b: Placed): (Band & { direction: Direction }) | null {
  if (!isInseparable(scene, a.satellite.id, b.satellite.id)) return null;
  for (const direction of DIRECTIONS) {
    const band = shared(bandOf(a, direction), bandOf(b, direction));
    if (band && !isOtherBeam(a, b, direction) && !isOpposite(a.slot.polarization[direction], b.slot.polarization[direction])) return { ...band, direction };
  }
  return null;
}
