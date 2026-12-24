import { describe, expect, it } from 'vitest';
import { calcGmst } from 'ootk';
import { nadirBody, parseRelay, relayDelayMs, relayGeometry, relayLinkState } from '../src';
import type { CraftRadio, CraftState, Relay, RelayGeometry } from '../src';

const craft: CraftRadio = {
  downlink: { frequencyHz: 2.245e9, powerW: 1, bitRateBps: 8000, requiredEbN0Db: 6 },
  uplink: { frequencyHz: 2.067e9, systemTemperatureK: 500, bitRateBps: 32000, requiredEbN0Db: 11 }, lineLossDb: 1,
  antennas: [{ boresight: [0, 0, 1], peakGainDbi: 6, beamwidthDeg: 90, floorGainDbi: -12 }, { boresight: [0, 0, -1], peakGainDbi: 6, beamwidthDeg: 90, floorGainDbi: -12 }],
};
const relay: Relay = {
  id: 'relay', name: 'Relay', lonDeg: 30, terminal: { latDeg: 0, lonDeg: 30, altM: 0 }, fieldOfViewDeg: 10.5,
  forward: { eirpDbw: 48.5 }, return: { gOverTDbK: 8.5 }, feeder: { forwardCn0DbHz: 200, returnCn0DbHz: 200 }, extraLossDb: 1,
};
const T0 = Date.UTC(2026, 11, 19, 3);
/** A craft over the equator, `off` degrees east of the relay. */
const over = (off: number, r = 6928, vKmS: [number, number, number] = [0, 0, 0]): CraftState => {
  const a = calcGmst(new Date(T0)).gmst + ((relay.lonDeg + off) * Math.PI) / 180;
  return { utcMs: T0, rate: 1, linkMode: 'MISSION', transmitting: true, rKm: [r * Math.cos(a), r * Math.sin(a), 0], vKmS, q: [0, 0, 0, 1] };
};
const seen = (o: Partial<RelayGeometry> = {}): RelayGeometry => ({ rangeKm: 44_120, dopplerFactor: 1, toRelayBody: [0, 0, 1], offNadirDeg: 5, isBehindEarth: false, isInView: true, ...o });

describe('the hop between a relay and a craft', () => {
  it('has the distance and the angle of a plane triangle', () => {
    // Law of cosines with 42,164.1 km, 6928 km and 90 degrees between them.
    const g = relayGeometry(over(90), relay);
    expect(g.rangeKm).toBeCloseTo(Math.hypot(42_164.137, 6928), 0);
    expect(g.offNadirDeg).toBeCloseTo((Math.atan2(6928, 42_164.137) * 180) / Math.PI, 2);
    expect(relayGeometry(over(0), relay)).toMatchObject({ isInView: true }); expect(relayGeometry(over(0), relay).rangeKm).toBeCloseTo(42_164.137 - 6928, 0);
  });

  it('ends where Earth comes between them', () => {
    // Horizon of both: acos(RE / r) + acos(RE / 42,164.1) = 22.98 + 81.30 degrees.
    const edge = ((Math.acos(6378.137 / 6928) + Math.acos(6378.137 / 42_164.137)) * 180) / Math.PI;
    for (const sign of [1, -1]) {
      expect(relayGeometry(over(sign * (edge - 0.1)), relay)).toMatchObject({ isBehindEarth: false, isInView: true });
      expect(relayGeometry(over(sign * (edge + 0.1)), relay)).toMatchObject({ isBehindEarth: true, isInView: false });
    }
    expect(relayGeometry(over(180), relay).isBehindEarth).toBe(true);
  });

  it('ends at the field of view for a craft that is high', () => {
    const g = relayGeometry(over(90, 20_000), relay);
    expect(g).toMatchObject({ isBehindEarth: false, isInView: false }); expect(g.offNadirDeg).toBeGreaterThan(10.5);
  });

  it('has the Doppler shift of a craft that comes closer', () => {
    // Beside Earth, flying straight toward the relay at 7.5 km/s; the relay itself moves across at right angles.
    const s = over(0), n = Math.hypot(...s.rKm), up = s.rKm.map((x) => (7.5 * x) / n) as [number, number, number];
    expect(relayGeometry({ ...s, vKmS: up }, relay).dopplerFactor - 1).toBeCloseTo(7.5 / 299_792.458, 7);
  });

  it('takes the signal the way from the terminal over the relay', () => {
    // The terminal is right below the relay: 35,786 km up and 44,120 km on.
    expect(relayDelayMs(relay, 44_120)).toBeCloseTo(((35_786 + 44_120) / 299_792.458) * 1000, 1);
  });
});

describe('the budget over a relay, worked by hand', () => {
  it('to the craft: 48.5 dBW, 191.65 dB of path, 1 dB lost, 5 dBi on 500 K', () => {
    // 48.5 - 191.65 - 1 + 5 - 26.99 + 228.60 = 62.46 dB-Hz; less 45.05 dB for 32 kbit/s and the 11 dB needed.
    const { forward, antenna } = relayLinkState(craft, relay, seen());
    expect(forward!.cn0DbHz).toBeCloseTo(62.46, 1); expect(forward!.marginDb).toBeCloseTo(6.41, 1); expect(antenna.index).toBe(0);
  });

  it('from the craft: 0 dBW and 5 dBi, 192.37 dB of path, 1 dB lost, 8.5 dB/K', () => {
    // 5 - 192.37 - 1 + 8.5 + 228.60 = 48.73 dB-Hz; less 39.03 dB for 8 kbit/s and the 6 dB needed.
    const at = (rate?: number) => relayLinkState(craft, relay, seen(), rate).return!;
    expect(at().cn0DbHz).toBeCloseTo(48.73, 1); expect(at().marginDb).toBeCloseTo(3.7, 1);
    expect(at(125_000).marginDb).toBeCloseTo(3.7 - 11.94, 1);
  });

  it('adds the noise of the hop to the ground terminal', () => {
    const alone = relayLinkState(craft, relay, seen()).return!, { craftHopCn0DbHz } = alone;
    // Two equal hops give 3.01 dB less than one.
    const equal = relayLinkState(craft, { ...relay, feeder: { ...relay.feeder, returnCn0DbHz: craftHopCn0DbHz } }, seen()).return!;
    expect(equal.cn0DbHz).toBeCloseTo(alone.cn0DbHz - 3.01, 1); expect(equal.craftHopCn0DbHz).toBe(craftHopCn0DbHz);
  });

  it('takes the better antenna, and has no budget out of view', () => {
    expect(relayLinkState(craft, relay, seen({ toRelayBody: [0, 0, -1] })).antenna.index).toBe(1);
    expect(relayLinkState(craft, relay, seen({ isInView: false }))).toMatchObject({ forward: null, return: null });
  });
});

describe('a relay from JSON', () => {
  it('reads a complete one and leaves unknown fields out', () => { expect(parseRelay({ ...JSON.parse(JSON.stringify(relay)), note: 'x' })).toEqual(relay); });
  it('refuses one with a part that is missing or not possible', () => {
    for (const bad of [null, [], {}, { ...relay, id: '' }, { ...relay, lonDeg: 400 }, { ...relay, extraLossDb: -1 }, { ...relay, terminal: undefined }, { ...relay, forward: { eirpDbw: '48' } }, { ...relay, return: { gOverTDbK: Number.NaN } }, { ...relay, feeder: { forwardCn0DbHz: 90 } }]) expect(parseRelay(bad)).toBeNull();
  });
});

it('puts the flight direction and the ground on the axes of a craft that points to nadir', () => {
  const s = { rKm: [7000, 0, 0] as [number, number, number], vKmS: [0, 7.5, 0] as [number, number, number] };
  const near = (a: number[], b: number[]) => a.forEach((x, i) => expect(x).toBeCloseTo(b[i]!, 9));
  near(nadirBody(s, [-1, 0, 0]), [0, -1, 0]); near(nadirBody(s, [0, 1, 0]), [0, 0, 1]);
});
