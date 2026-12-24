import { describe, expect, it } from 'vitest';
import { DEFAULT_STATION, KLSAT_TLE, OrbitModel, SCHEDULE_MAX_BYTES, WHITE_SANDS_STATION, buildDemoSchedule, buildEnduranceSchedule, mergeContacts } from '../src';
import type { DemoResult } from '../src';

const T0 = Date.UTC(2026, 11, 19);
const further = [{ id: 'white-sands', station: WHITE_SANDS_STATION }];

/** The contacts of a schedule, from its AOS and LOS events; fails unless they alternate. */
function contacts({ schedule, meta }: DemoResult) {
  const out: { aosS: number; losS: number }[] = [];
  let from: number | null = schedule.initial.contact ? 0 : null;
  for (const e of schedule.events) {
    if (e.kind === 'AOS') { expect(from).toBeNull(); expect(e.tS).toBeGreaterThan(out.at(-1)?.losS ?? -1); from = e.tS; }
    if (e.kind === 'LOS') { expect(from).not.toBeNull(); out.push({ aosS: from!, losS: e.tS }); from = null; }
  }
  if (from !== null) out.push({ aosS: from, losS: meta.windowSimS });
  return out;
}

/** What the union must be, built another way: every second is in contact when some site's pass holds it. */
function secondsInContact({ meta }: DemoResult) {
  const held = new Uint8Array(meta.windowSimS);
  for (const site of meta.sites!) for (const p of site.passes) held.fill(1, Math.max(0, p.aosS), Math.min(meta.windowSimS, p.losS));
  return held;
}

function checkUnion(made: DemoResult) {
  const held = new Uint8Array(made.meta.windowSimS);
  for (const c of contacts(made)) held.fill(1, c.aosS, c.losS);
  expect(held).toEqual(secondsInContact(made));
}

describe('contacts of several sites', () => {
  it('joins overlapping, touching and nested contacts and keeps separate ones apart', () => {
    const p = (aosS: number, losS: number) => ({ aosS, losS, maxElDeg: 10 });
    expect(mergeContacts([p(100, 200), p(0, 50), p(50, 60), p(150, 300), p(160, 170), p(301, 400)]))
      .toEqual([{ aosS: 0, losS: 60 }, { aosS: 100, losS: 300 }, { aosS: 301, losS: 400 }]);
  });

  it('gives the union at the longest schedule, inside the size limit, and leaves the first site as it is', () => {
    const opts = { missionId: 'm', startMs: T0, hours: 72 };
    const one = buildEnduranceSchedule(opts), two = buildEnduranceSchedule({ ...opts, furtherStations: further });
    expect(one.meta).not.toHaveProperty('sites');
    expect(two.meta.passes).toEqual(one.meta.passes);
    expect(two.meta.station).toEqual(DEFAULT_STATION);
    expect(two.meta.sites!.map((s) => s.id)).toEqual(['primary', 'white-sands']);
    expect(two.meta.sites![0]!.passes).toEqual(one.meta.passes);
    checkUnion(two);
    // Some passes are seen by both, so there are fewer contacts than passes.
    expect(contacts(two).length).toBeLessThan(two.meta.sites!.reduce((n, s) => n + s.passes.length, 0));
    expect(two.meta.endurance!.contactS).toBeGreaterThan(one.meta.endurance!.contactS);
    expect(new TextEncoder().encode(JSON.stringify(two.schedule)).length).toBeLessThanOrEqual(SCHEDULE_MAX_BYTES);
  }, 60_000);

  it('gives the union in the demo schedule too', () => {
    const made = buildDemoSchedule({ missionId: 'm', fromMs: T0, furtherStations: further });
    expect(made.meta.passes).toEqual(buildDemoSchedule({ missionId: 'm', fromMs: T0 }).meta.passes);
    checkUnion(made);
  });

  it('starts in contact when only a further site sees the craft', () => {
    const first = new OrbitModel(KLSAT_TLE, DEFAULT_STATION), second = new OrbitModel(KLSAT_TLE, WHITE_SANDS_STATION);
    let startMs = T0;
    while (first.look(startMs).contact || !second.look(startMs).contact) startMs += 10_000;
    const made = buildEnduranceSchedule({ missionId: 'm', startMs, hours: 2, furtherStations: further });
    expect(made.schedule.initial.contact).toBe(true);
    checkUnion(made);
  });

  it('refuses two sites with one id', () => {
    expect(() => buildEnduranceSchedule({ missionId: 'm', startMs: T0, hours: 1, stationId: 'white-sands', furtherStations: further })).toThrow('same id');
  });
});
