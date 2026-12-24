import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Vector3D, calcGmst, ecef2eci } from 'ootk';
import { describe, expect, it } from 'vitest';
import { operateTransponder } from '@klgs/equipment';
import { parseRelay, relayGeometry, relayLinkState } from '@klgs/space-link';
import type { CraftRadio, CraftState, Relay, RelayGeometry } from '@klgs/space-link';
import { relaysOf } from '../src/run';

// Both models of a repeater here against the test cases that klsat keeps for every implementation.
const klsat = join(__dirname, '../../../missions/klsat'), shared = join(klsat, 'relays/klsat-relay-1.json');
const { tolerance, cases } = JSON.parse(readFileSync(join(klsat, 'protocol/vectors/repeater.json'), 'utf8')) as { tolerance: { db: number; km: number; deg: number }; cases: any[] };
const of = (op: string) => cases.filter((c) => c.op === op).map((c) => [c.name, c] as const);
const near = (got: number, want: number | null, within = tolerance.db) => (want === null ? expect(got).toBe(Infinity) : expect(Math.abs(got - want)).toBeLessThanOrEqual(within));

it('knows every kind of case', () => { expect(of('operate').length + of('relay').length + of('view').length).toBe(cases.length); });

it.each(of('operate'))('operates a channel: %s', (_, { channel: c, carriers, expect: want }) => {
  const got = operateTransponder(
    { sfdDbwM2: c.sfdDbwM2, gOverTDbK: c.gOverTDbK, satEirpDbw: c.eirpDbw, amplifier: c.amplifier, gainMode: c.gainMode, alcOboDb: c.alcOboDb ?? 0, alcRangeDb: c.alcRangeDb ?? 0 },
    carriers.map((x: any, i: number) => ({ signalId: String(i), isoPowerDbm: x.isotropicDbw + 30, bandwidthHz: x.bandwidthHz })), c.receiveHz, c.bandwidthHz,
  );
  near(got.iboDb, want.inputBackoffDb); near(got.oboDb, want.outputBackoffDb); near(got.carrierToImDb, want.carrierToIm3Db);
  expect(got.carriers).toHaveLength(want.carriers.length);
  want.carriers.forEach((w: any, i: number) => {
    const g = got.carriers[i]!;
    near(g.eirpDbm - 30, w.eirpDbw); near(g.cn0UpDbHz, w.receiveCn0DbHz); near(g.cn0ImDbHz, w.intermodulationCn0DbHz); near(g.upstreamCn0DbHz, w.upstreamCn0DbHz);
  });
});

const relay: Relay = { id: 'r', name: 'R', lonDeg: 0, terminal: { latDeg: 0, lonDeg: 0, altM: 0 }, fieldOfViewDeg: 10.5, forward: { eirpDbw: 0 }, return: { gOverTDbK: 0 }, feeder: { forwardCn0DbHz: 0, returnCn0DbHz: 0 }, extraLossDb: 0 };

it.each(of('relay'))('adds up both hops: %s', (_, c) => {
  // One craft whose G/T toward the relay and whose EIRP are both those of the case.
  const radio: CraftRadio = {
    downlink: { frequencyHz: c.frequencyHz, powerW: 10 ** (c.eirpDbw / 10), bitRateBps: 1000, requiredEbN0Db: 0 },
    uplink: { frequencyHz: c.frequencyHz, systemTemperatureK: 10 ** (-c.gOverTDbK / 10), bitRateBps: 1000, requiredEbN0Db: 0 },
    lineLossDb: 0, antennas: [{ boresight: [0, 0, 1], peakGainDbi: 0, beamwidthDeg: 90, floorGainDbi: -20 }],
  };
  const g: RelayGeometry = { rangeKm: c.rangeKm, dopplerFactor: 1, toRelayBody: [0, 0, 1], offNadirDeg: 0, isBehindEarth: false, isInView: true };
  const link = relayLinkState(radio, { ...relay, forward: { eirpDbw: c.eirpDbw }, return: { gOverTDbK: c.gOverTDbK }, feeder: { forwardCn0DbHz: c.groundHopCn0DbHz, returnCn0DbHz: c.groundHopCn0DbHz }, extraLossDb: c.extraLossDb }, g);
  for (const d of [link.forward!, link.return!]) { near(d.craftHopCn0DbHz, c.expect.spaceHopCn0DbHz); near(d.cn0DbHz, c.expect.cn0DbHz); }
});

it.each(of('view'))('sees a craft or not: %s', (_, c) => {
  const utcMs = Date.UTC(2026, 11, 19), { x, y, z } = ecef2eci(new Vector3D(...(c.craftKm as [never, never, never])), calcGmst(new Date(utcMs)).gmst);
  const craft: CraftState = { utcMs, rate: 1, linkMode: 'MISSION', transmitting: true, rKm: [x, y, z], vKmS: [0, 0, 0], q: [0, 0, 0, 1] };
  const g = relayGeometry(craft, { lonDeg: c.lonDeg, fieldOfViewDeg: c.maxOffNadirDeg });
  near(g.rangeKm, c.expect.rangeKm, tolerance.km); near(g.offNadirDeg, c.expect.offNadirDeg, tolerance.deg);
  expect([g.isBehindEarth, g.isInView]).toEqual([c.expect.behindEarth, c.expect.inView]);
});

describe('the shared description of a relay', () => {
  const file = () => JSON.parse(readFileSync(shared, 'utf8'));
  it('becomes a relay', () => {
    expect(relaysOf(shared)).toEqual([{
      id: 'klsat-relay-1', name: 'KLSAT Relay 1', lonDeg: -40, terminal: { latDeg: 30, lonDeg: -30, altM: 0 }, fieldOfViewDeg: 10.5,
      forward: { eirpDbw: 48.5 }, return: { gOverTDbK: 8.5 }, feeder: { forwardCn0DbHz: 90, returnCn0DbHz: 90 }, extraLossDb: 1,
    }]);
  });
  it('prefers the values of a channel, takes no extra loss as 0 and leaves out channels from ground to ground', () => {
    const r = file(); r.repeater.channels[0].eirpDbw = 40; r.repeater.channels[1].gOverTDbK = 5; delete r.repeater.sides.space.extraLossDb;
    r.repeater.channels.push({ id: 'plain', from: 'ground', to: 'ground', bandwidthHz: 36e6, groundHopCn0DbHz: 90 });
    expect(parseRelay(r)).toMatchObject({ forward: { eirpDbw: 40 }, return: { gOverTDbK: 5 }, extraLossDb: 0 });
  });
  it.each<[string, (repeater: any) => void]>([
    ['another version', (r) => { r.version = 2; }],
    ['no way back', (r) => { r.channels.pop(); }],
    ['two ways out', (r) => { r.channels.push({ ...r.channels[0], id: 'second' }); }],
    ['a way back over another side', (r) => { r.sides.other = { ...r.sides.space }; r.channels[1].from = 'other'; }],
    ['a side that does not exist', (r) => { r.channels[0].to = 'constructor'; }],
    ['no terminal', (r) => { delete r.sides.ground.terminal; }],
    ['an amplifier in place of the ground hop', (r) => { delete r.channels[0].groundHopCn0DbHz; Object.assign(r.channels[0], { sfdDbwM2: -88, amplifier: 'twta', gainMode: 'fgm' }); }],
  ])('is refused with %s', (_, change) => { const r = file(); change(r.repeater); expect(parseRelay(r)).toBeNull(); });
});
