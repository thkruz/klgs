import { operateTransponder } from '@klgs/equipment';
import type { RepeaterSide } from '@klgs/space-link';
import {
  carrierToNoiseDb, combineCarrierToNoiseDb, f699ReferencePatternDbi, freeSpacePathLossDb, geostationaryLookAngles, geostationaryPolarizationSkewDeg,
  geostationaryTopocentricSeparationDeg, linearOnCircularLossDb, linearPolarizationLossWithXpdDb, RftkDomainError, wavelengthM,
} from 'rftk';
import { SpectrumPlanError } from './read';
import type { Dish, Polarization } from './types';
import { bandAround, bandOf, centerOf, fits, isInseparable, isOpposite, isOtherBeam, shared } from './scene';
import type { Direction, Placed, Scene } from './scene';

const BOLTZMANN_DBW = 10 * Math.log10(1.380649e-23);
const ratio = (db: number): number => 10 ** (db / 10);

export interface Quality {
  /** With interference, dB. */
  cniDb: number;
  /** Noise and intermodulation alone, dB. */
  cnDb: number;
  /** Rise of the noise of the whole link by each other satellite, a ratio. */
  noiseRise: Map<string, number>;
}

/** Why a carrier has no calculated quality. */
export type NoQuality = 'outside-channel' | 'below-horizon' | 'toward-spacecraft' | 'channel-without-amplifier' | 'dish-not-given';

export interface LeftOut { isolation: 'polarization' | 'beam'; dish: string | null; victim: Placed; from: Placed }

export interface Evaluation {
  quality: Map<string, Quality>;
  without: Map<string, { reason: NoQuality; dish?: string }>;
  /** Left out because an isolation is not known: one pair of carriers, the disturbed one first, for each two satellites and dish. */
  leftOut: Map<string, LeftOut>;
}

const siteOf = (d: Dish) => ({ latitudeDeg: d.latDeg, longitudeDeg: d.lonDeg, heightM: d.altM });

function gainDbi(dish: Dish, direction: Direction, offAxisDeg: number, frequencyHz: number): number {
  const peak = direction === 'up' ? dish.transmitGainDbi : dish.receiveGainDbi;
  if (offAxisDeg === 0) return peak;
  if (typeof dish.pattern === 'function') return dish.pattern(offAxisDeg, frequencyHz);
  try {
    return f699ReferencePatternDbi({ frequencyGHz: frequencyHz / 1e9, diameterOverWavelength: dish.diameterM / wavelengthM(frequencyHz), peakGainDbi: peak, offAxisDeg });
  } catch (e) {
    // A gain that a dish of this size cannot have, or a frequency that the pattern does not cover.
    if (e instanceof RftkDomainError) throw new SpectrumPlanError(`dishes.${dish.id}.pattern`, e.message);
    throw e;
  }
}

const isLinear = (p: Polarization) => p === 'H' || p === 'V';

/** Loss of a signal in polarization `other` in a dish set to `wanted`, or the same for sending. Null: isolation not known. */
function polarizationLossDb(scene: Scene, dish: Dish, wanted: { satellite: string; is: Polarization | null }, other: { satellite: string; is: Polarization | null }): number | null {
  if (wanted.is === null || other.is === null) return 0;
  const onAxis = isInseparable(scene, wanted.satellite, other.satellite);
  const isolation = onAxis ? dish.crossPolarIsolationDb : dish.offAxisCrossPolarIsolationDb;
  if (isLinear(wanted.is) !== isLinear(other.is)) return linearOnCircularLossDb();
  if (isolation === null) return isOpposite(wanted.is, other.is) ? null : 0;
  if (!isLinear(wanted.is)) return wanted.is === other.is ? 0 : isolation;
  // Two satellites are seen with their axes turned by different angles. At the zenith the angle has no meaning.
  const lons = [wanted, other].map((x) => scene.lonDeg.get(x.satellite)!);
  const turned = onAxis || lons.some((lon) => geostationaryLookAngles(siteOf(dish), lon).elevationDeg > 89.999)
    ? 0 : geostationaryPolarizationSkewDeg(siteOf(dish), lons[0]!) - geostationaryPolarizationSkewDeg(siteOf(dish), lons[1]!);
  return linearPolarizationLossWithXpdDb({ skewDeg: turned + (wanted.is === other.is ? 0 : 90), xpdDb: isolation });
}

/** Loss from a dish to a satellite in free space, or null if it is under the horizon or has no fixed place. */
function pathLossDb(scene: Scene, dish: Dish, satellite: string, frequencyHz: number): number | null {
  const lon = scene.lonDeg.get(satellite) ?? null;
  if (lon === null) return null;
  const { elevationDeg, rangeM } = geostationaryLookAngles(siteOf(dish), lon);
  return elevationDeg < 0 ? null : freeSpacePathLossDb({ distanceM: rangeM, frequencyHz });
}

const separationDeg = (scene: Scene, dish: Dish, a: string, b: string): number =>
  (a === b ? 0 : geostationaryTopocentricSeparationDeg(siteOf(dish), scene.lonDeg.get(a)!, scene.lonDeg.get(b)!));

const sideOf = (p: Placed, d: Direction): RepeaterSide | null => { const s = p.slot.side[d]; return s === null ? null : p.satellite.repeater!.sides.get(s)!; };
function sendingDish(scene: Scene, p: Placed): Dish | null {
  const id = p.carrier ? p.carrier.sendingDish : p.own!.dish;
  return id === null ? null : scene.dishes.get(id)!;
}

/** Why the uplink of a carrier disturbs nothing in `evaluate` although it has one from the ground. Null: it is counted. */
export function uplinkLeftOut(scene: Scene, p: Placed): 'dish-not-given' | 'below-horizon' | null {
  const hz = centerOf(p, 'up'), dish = sendingDish(scene, p);
  if (hz === null || sideOf(p, 'up')?.toward === 'spacecraft') return null;
  if (!dish) return 'dish-not-given';
  return pathLossDb(scene, dish, p.satellite.id, hz) === null ? 'below-horizon' : null;
}

/** Part of the power of `p` inside the band of `width` around `centerHz`, with its power spread evenly. */
function partInside(p: Placed, d: Direction, centerHz: number, width: number): number {
  const s = shared(bandOf(p, d), bandAround(centerHz, width));
  return s ? (s.highHz - s.lowHz) / p.bandwidthHz : 0;
}

/**
 * C/(N+I) of every carrier through a repeater from ground to ground. Neighbors are counted through the dish patterns on both
 * hops, and take their part of the amplifier, but their intermodulation products are not counted. The beam of a satellite is taken to cover every dish at full level. A loss on the way, such as rain, holds for every satellite in
 * the same direction. Toward others it is not known, and taken as none.
 */
export function evaluate(scene: Scene, placed: readonly Placed[]): Evaluation {
  const quality: Evaluation['quality'] = new Map(), without: Evaluation['without'] = new Map(), leftOut: Evaluation['leftOut'] = new Map();
  const leaveOut = (isolation: 'polarization' | 'beam', dish: string | null, victim: Placed, from: Placed): null => {
    const key = [isolation, dish ?? '', victim.satellite.id, from.satellite.id].join(':');
    if (!leftOut.has(key)) leftOut.set(key, { isolation, dish, victim, from });
    return null;
  };

  /** Level of the uplink of `p` at the satellite of `at`, dBW, for the receiver of `at`. Null if nothing arrives. */
  const arriving = (p: Placed, at: Placed): number | null => {
    const dish = sendingDish(scene, p), hz = centerOf(p, 'up'), side = sideOf(at, 'up');
    if (!dish || hz === null || side?.toward !== 'ground' || (p.slot.side.up !== null && sideOf(p, 'up')!.toward !== 'ground')) return null;
    const path = pathLossDb(scene, dish, at.satellite.id, hz);
    if (path === null) return null;
    const own = p.satellite.id, level = (p.carrier?.uplinkEirpDbw ?? p.own!.eirpDbw) - (isInseparable(scene, own, at.satellite.id) ? p.carrier?.uplinkLossDb ?? 0 : 0) - path - side.extraLossDb;
    if (p.slot.channel === at.slot.channel && own === at.satellite.id) return level;
    if (scene.lonDeg.get(own) == null) return null;
    if (isOtherBeam(p, at, 'up')) return leaveOut('beam', null, at, p);
    const loss = polarizationLossDb(scene, dish, { satellite: at.satellite.id, is: at.slot.polarization.up }, { satellite: own, is: p.slot.polarization.up });
    if (loss === null) return leaveOut('polarization', dish.id, at, p);
    return level - gainDbi(dish, 'up', 0, hz) + gainDbi(dish, 'up', separationDeg(scene, dish, own, at.satellite.id), hz) - loss;
  };

  // The operating point of every channel with an amplifier.
  const eirpDbw = new Map<string, number>(), upstreamCn0DbHz = new Map<string, number>();
  const seen = new Set<unknown>();
  for (const first of placed) {
    const c = first.slot.channel;
    if (first.own?.direction === 'down') eirpDbw.set(first.id, first.own.eirpDbw);
    if (!c || (c.eirpDbw === null && !c.amplifier)) continue;
    if (!c.amplifier) { eirpDbw.set(first.id, c.eirpDbw!); continue; }
    if (seen.has(c)) continue;
    seen.add(c);
    const inputs = placed.flatMap((p) => {
      const part = partInside(p, 'up', c.receiveHz!, c.bandwidthHz);
      const level = part > 0 ? arriving(p, first) : null;
      // The model takes all carriers as equally strong for its intermodulation products. A leak is not one of them: with an
      // endless bandwidth it takes its part of the power and makes no products.
      return level === null ? [] : [{ signalId: p.id, isoPowerDbm: level + 30 + 10 * Math.log10(part), bandwidthHz: p.slot.channel === c ? p.bandwidthHz : Infinity }];
    });
    const point = operateTransponder({ ...c.amplifier, gOverTDbK: c.gOverTDbK!, satEirpDbw: c.eirpDbw! }, inputs, c.receiveHz!, c.bandwidthHz);
    const out = new Map(point.carriers.map((x) => [x.signalId, x]));
    for (const p of placed) {
      if (p.slot.channel !== c) continue;
      const x = out.get(p.id);
      // The level of an uplink from an unknown dish is not known, so it counts as a carrier with all of the power.
      eirpDbw.set(p.id, x ? x.eirpDbm - 30 : c.eirpDbw!);
      if (x) upstreamCn0DbHz.set(p.id, x.upstreamCn0DbHz);
    }
  }

  for (const k of placed) {
    const c = k.carrier, ch = k.slot.channel;
    if (!c || !ch) continue;
    const no = (reason: NoQuality, dish?: string): void => { without.set(k.id, dish === undefined ? { reason } : { reason, dish }); };
    if (!fits(k, k.offsetHz)) { no('outside-channel'); continue; }
    if (sideOf(k, 'up')!.toward !== 'ground' || sideOf(k, 'down')!.toward !== 'ground') { no('toward-spacecraft'); continue; }
    if (!ch.amplifier) { no('channel-without-amplifier'); continue; }
    if (c.sendingDish === null || c.receivingDish === null) { no('dish-not-given'); continue; }
    const dish = scene.dishes.get(c.receivingDish)!, hz = centerOf(k, 'down')!, up = centerOf(k, 'up')!;
    const level = arriving(k, k), path = pathLossDb(scene, dish, k.satellite.id, hz);
    if (level === null || path === null) { no('below-horizon', level === null ? c.sendingDish : c.receivingDish); continue; }

    const peak = gainDbi(dish, 'down', 0, hz);
    const received = eirpDbw.get(k.id)! - sideOf(k, 'down')!.extraLossDb - path - c.downlinkLossDb + peak;
    const downCn0 = received - (BOLTZMANN_DBW + 10 * Math.log10(dish.systemTemperatureK));
    const cnDb = combineCarrierToNoiseDb([upstreamCn0DbHz.get(k.id)!, downCn0].map((cn0DbHz) => carrierToNoiseDb({ cn0DbHz, noiseBandwidthHz: k.bandwidthHz })));

    const interference = new Map<string, number>();
    const add = (from: Placed, iOverC: number): void => { interference.set(from.satellite.id, (interference.get(from.satellite.id) ?? 0) + iOverC); };
    for (const p of placed) {
      if (p === k) continue;
      const partUp = partInside(p, 'up', up, k.bandwidthHz);
      const upLevel = partUp > 0 ? arriving(p, k) : null;
      if (upLevel !== null) add(p, partUp * ratio(upLevel - level));

      const partDown = partInside(p, 'down', hz, k.bandwidthHz), power = eirpDbw.get(p.id), side = sideOf(p, 'down');
      if (partDown === 0 || power === undefined || side?.toward === 'spacecraft') continue;
      const from = centerOf(p, 'down')!, way = pathLossDb(scene, dish, p.satellite.id, from);
      if (way === null) continue;
      if (isOtherBeam(p, k, 'down')) { leaveOut('beam', null, k, p); continue; }
      const loss = polarizationLossDb(scene, dish, { satellite: k.satellite.id, is: k.slot.polarization.down }, { satellite: p.satellite.id, is: p.slot.polarization.down });
      if (loss === null) { leaveOut('polarization', dish.id, k, p); continue; }
      const faded = isInseparable(scene, k.satellite.id, p.satellite.id) ? c.downlinkLossDb : 0;
      const i = power - (side?.extraLossDb ?? 0) - way - faded - loss + gainDbi(dish, 'down', separationDeg(scene, dish, k.satellite.id, p.satellite.id), hz);
      add(p, partDown * ratio(i - received));
    }
    const all = [...interference.values()].reduce((a, b) => a + b, 0), n = ratio(-cnDb);
    quality.set(k.id, {
      cnDb, cniDb: -10 * Math.log10(n + all),
      noiseRise: new Map([...interference].filter(([s]) => s !== k.satellite.id).map(([s, i]) => [s, i / n])),
    });
  }
  return { quality, without, leftOut };
}
