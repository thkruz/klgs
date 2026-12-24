import { Earth, Vector3D, calcGmst, ecef2eci, lla2ecef } from 'ootk';
import { BOLTZMANN_DBW_PER_K_HZ, combineCarrierToNoiseDb, ebN0Db, freeSpacePathLossDb, wattsToDbw } from 'rftk';
import { geometry, offAxisDeg } from './geometry';
import type { LinkGeometry, Site } from './geometry';
import { cosinePatternGainDbi } from './rf';
import type { Direction } from './link';
import type { CraftRadio, CraftState } from './radio';

/** Height of the geostationary orbit over the equator, m. */
const GEOSTATIONARY_ALTITUDE_M = 35_786_000;

/**
 * A spacecraft in geostationary orbit that repeats signals between a ground terminal and another spacecraft. It only
 * repeats: it does not decode, store or change a frame. Its antenna toward the other spacecraft is steered and is taken
 * as pointed exactly.
 */
export interface Relay {
  id: string;
  name: string;
  lonDeg: number;
  /** The ground terminal that works with the relay. It is none of the ground sites and has its own equipment. */
  terminal: Site;
  /** Largest angle between the direction to Earth's center and the antenna toward the other spacecraft. */
  fieldOfViewDeg: number;
  /** Toward the other spacecraft. */
  forward: { eirpDbw: number };
  /** From the other spacecraft. */
  return: { gOverTDbK: number };
  /** C/N0 of the hop between the ground terminal and the relay alone, each way. */
  feeder: { forwardCn0DbHz: number; returnCn0DbHz: number };
  /** Polarization mismatch and pointing toward the other spacecraft, each way. */
  extraLossDb: number;
}

/** The hop between a relay and the spacecraft it serves. */
export interface RelayGeometry extends Pick<LinkGeometry, 'rangeKm' | 'dopplerFactor'> {
  /** Direction from the craft to the relay in body axes, unit length. */
  toRelayBody: LinkGeometry['toStationBody'];
  /** Angle at the relay between Earth's center and the craft. */
  offNadirDeg: number;
  /** Earth is between the two. The atmosphere is left out. */
  isBehindEarth: boolean;
  /** Not behind Earth, and inside the field of view of the relay's antenna. */
  isInView: boolean;
}

export interface RelayDirection extends Pick<Direction, 'cn0DbHz' | 'ebN0Db' | 'marginDb'> {
  /** C/N0 of the hop between the relay and the craft alone. */
  craftHopCn0DbHz: number;
  /** C/N0 of the hop between the ground terminal and the relay alone. */
  feederCn0DbHz: number;
}
export interface RelayLinkState {
  /** Best antenna of the craft for this direction: its index, the angle off its beam and its gain. */
  antenna: { index: number; offAxisDeg: number; gainDbi: number };
  /** To the craft and from it, both hops together. Null while the craft is not in view. */
  forward: RelayDirection | null;
  return: RelayDirection | null;
}

const SPEED_OF_LIGHT_KM_S = 299_792.458;
const ecefOf = (s: Site) => lla2ecef({ lat: s.latDeg, lon: s.lonDeg, alt: s.altM / 1000 } as never);

/** Time that a signal needs from the ground terminal over the relay to a craft at this distance from the relay, or back. */
export function relayDelayMs(relay: Pick<Relay, 'lonDeg' | 'terminal'>, rangeKm: number): number {
  const a = ecefOf(relaySite(relay)), b = ecefOf(relay.terminal);
  return ((Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) + rangeKm) / SPEED_OF_LIGHT_KM_S) * 1000;
}

/** A geostationary spacecraft turns with Earth, so to the geometry it is a very high station. */
export const relaySite = (relay: Pick<Relay, 'lonDeg'>): Site => ({ latDeg: 0, lonDeg: relay.lonDeg, altM: GEOSTATIONARY_ALTITUDE_M });

export function relayGeometry(s: CraftState, relay: Pick<Relay, 'lonDeg' | 'fieldOfViewDeg'>): RelayGeometry {
  const site = relaySite(relay), g = geometry(s, site);
  const { x, y, z } = ecef2eci(ecefOf(site), calcGmst(new Date(s.utcMs)).gmst);
  const at = new Vector3D(x, y, z), craft = new Vector3D(...(s.rKm as [never, never, never]));
  const isBehindEarth = !craft.sight(at as never, Earth.radiusEquator);
  // Seen from the relay, Earth's center is at -90 degrees of elevation.
  const offNadirDeg = 90 + g.elDeg;
  return { rangeKm: g.rangeKm, dopplerFactor: g.dopplerFactor, toRelayBody: g.toStationBody, offNadirDeg, isBehindEarth, isInView: !isBehindEarth && offNadirDeg <= relay.fieldOfViewDeg };
}

/** Both hops in both directions for one moment. The receivers are assumed to follow the Doppler shift. */
export function relayLinkState(craft: CraftRadio, relay: Relay, g: RelayGeometry, bitRateBps = craft.downlink.bitRateBps): RelayLinkState {
  const antenna = craft.antennas
    .map((a, index) => { const off = offAxisDeg(a.boresight, g.toRelayBody); return { index, offAxisDeg: off, gainDbi: cosinePatternGainDbi({ ...a, offAxisDeg: off }) }; })
    .reduce((best, a) => (a.gainDbi > best.gainDbi ? a : best));
  const direction = (eirpDbw: number, gOverTDbK: number, feederCn0DbHz: number, frequencyHz: number, channel: { bitRateBps: number; requiredEbN0Db: number }): RelayDirection => {
    const hop = eirpDbw + gOverTDbK - freeSpacePathLossDb({ distanceM: g.rangeKm * 1000, frequencyHz }) - relay.extraLossDb - BOLTZMANN_DBW_PER_K_HZ;
    // The relay sends on the noise that it received, so the noise of both hops adds up.
    const cn0DbHz = combineCarrierToNoiseDb([hop, feederCn0DbHz]);
    const eb = ebN0Db({ cn0DbHz, bitRateBps: channel.bitRateBps });
    return { cn0DbHz, ebN0Db: eb, marginDb: eb - channel.requiredEbN0Db, craftHopCn0DbHz: hop, feederCn0DbHz };
  };
  const { uplink, downlink } = craft, craftGainDb = antenna.gainDbi - craft.lineLossDb;
  return {
    antenna,
    forward: g.isInView ? direction(relay.forward.eirpDbw, craftGainDb - 10 * Math.log10(uplink.systemTemperatureK), relay.feeder.forwardCn0DbHz, uplink.frequencyHz, uplink) : null,
    return: g.isInView ? direction(wattsToDbw(downlink.powerW) + craftGainDb, relay.return.gOverTDbK, relay.feeder.returnCn0DbHz, downlink.frequencyHz, { ...downlink, bitRateBps }) : null,
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const within = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && v >= min && v <= max;

/**
 * A `Relay` from a description that says what the spacecraft repeats (REPEATER.md of klsat, version 1), or null. It needs
 * one channel from the ground to other spacecraft and one back over the same side, each with the C/N0 of its ground hop:
 * a relay with its amplifier described is not modeled. Channels from ground to ground are left out. The center frequencies
 * and bandwidths are not compared with the radio of the craft.
 */
function fromRepeater(r: Record<string, unknown>): Record<string, unknown> | null {
  const { repeater } = r;
  if (!isRecord(repeater) || repeater.version !== 1 || !isRecord(repeater.sides) || !Array.isArray(repeater.channels)) return null;
  const sides = new Map(Object.entries(repeater.sides));
  const between = (from: string, to: string) => (repeater.channels as unknown[]).flatMap((channel) => {
    if (!isRecord(channel)) return [];
    const a = sides.get(String(channel.from)), b = sides.get(String(channel.to));
    return isRecord(a) && isRecord(b) && a.toward === from && b.toward === to ? [{ channel, from: a, to: b }] : [];
  });
  const forward = between('ground', 'spacecraft'), back = between('spacecraft', 'ground'), f = forward[0], b = back[0];
  if (!f || !b || forward.length > 1 || back.length > 1 || f.to !== b.from || f.from !== b.to) return null;
  return {
    id: r.id, name: r.name, lonDeg: r.lonDeg, terminal: f.from.terminal, fieldOfViewDeg: f.to.maxOffNadirDeg,
    forward: { eirpDbw: f.channel.eirpDbw ?? f.to.eirpDbw }, return: { gOverTDbK: b.channel.gOverTDbK ?? b.from.gOverTDbK },
    feeder: { forwardCn0DbHz: f.channel.groundHopCn0DbHz, returnCn0DbHz: b.channel.groundHopCn0DbHz }, extraLossDb: f.to.extraLossDb ?? 0,
  };
}

/** Reads a relay from JSON, as a `Relay` or as a description with a `repeater`. Null when something is missing or not possible. Unknown fields are left out. */
export function parseRelay(json: unknown): Relay | null {
  const r = isRecord(json) && 'repeater' in json ? fromRepeater(json) : json;
  if (!isRecord(r) || !isRecord(r.terminal) || !isRecord(r.forward) || !isRecord(r.return) || !isRecord(r.feeder)) return null;
  const { id, name, lonDeg, fieldOfViewDeg, extraLossDb } = r, { latDeg, lonDeg: terminalLonDeg, altM } = r.terminal;
  const { eirpDbw } = r.forward, { gOverTDbK } = r.return, { forwardCn0DbHz, returnCn0DbHz } = r.feeder;
  if (typeof id !== 'string' || !id || typeof name !== 'string' || !name) return null;
  if (!within(lonDeg, -180, 360) || !within(fieldOfViewDeg, 0, 90) || !within(extraLossDb, 0, 100)) return null;
  if (!within(latDeg, -90, 90) || !within(terminalLonDeg, -180, 360) || !within(altM, -500, 9000)) return null;
  if (!within(eirpDbw, -50, 100) || !within(gOverTDbK, -60, 60) || !within(forwardCn0DbHz, 0, 200) || !within(returnCn0DbHz, 0, 200)) return null;
  return { id, name, lonDeg, terminal: { latDeg, lonDeg: terminalLonDeg, altM }, fieldOfViewDeg, forward: { eirpDbw }, return: { gOverTDbK }, feeder: { forwardCn0DbHz, returnCn0DbHz }, extraLossDb };
}
