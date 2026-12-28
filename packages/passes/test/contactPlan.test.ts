import { describe, expect, it } from 'vitest';
import { stationConflicts } from '../src/conflicts';
import type { Contact } from '../src/conflicts';
import { buildContactPlan, computeCoverage } from '../src/contactPlan';
import { mergeSpans } from '../src/contactTimes';
import type { ContactPlanInputs } from '../src/contactPlan';

const DAY = 86_400_000;
const at = (hms: string): number => {
  const [h, m, s] = hms.split(':').map(Number);

  return ((h * 60 + m) * 60 + s) * 1000;
};
const contact = (craft: string, site: string, start: string, end: string): Contact => ({ craft, site, startMs: at(start), endMs: at(end) });
const inputs = (extra: Partial<ContactPlanInputs> = {}): ContactPlanInputs => ({ setupGapS: 30, rateMbps: 1, needMb: new Map(), minContactS: 180, ...extra });

// 34 contacts of three spacecraft over three sites in one day, computed separately with SGP4.
const KEY = `
  A RIDGE 04:53:45 04:58:48
  C RIDGE 05:58:13 06:06:23
  B RIDGE 06:14:46 06:22:59
  A RIDGE 06:31:27 06:39:31
  C ISLAND 07:27:53 07:34:03
  C RIDGE 07:39:24 07:45:06
  B ISLAND 07:43:49 07:51:09
  B RIDGE 07:56:43 08:01:20
  A ISLAND 08:00:02 08:07:59
  A RIDGE 08:14:16 08:17:24
  C COAST 08:20:17 08:24:41
  B COAST 08:35:49 08:42:05
  A COAST 08:51:46 08:59:07
  C ISLAND 09:06:58 09:13:46
  B ISLAND 09:24:18 09:29:45
  C COAST 09:57:30 10:05:50
  B COAST 10:14:17 10:22:18
  A COAST 10:31:12 10:38:43
  C RIDGE 12:42:13 12:49:13
  B RIDGE 12:58:37 13:06:12
  A RIDGE 13:15:04 13:23:05
  C RIDGE 14:21:28 14:29:19
  B RIDGE 14:38:18 14:45:30
  A RIDGE 14:55:20 15:01:27
  C COAST 16:42:22 16:49:37
  B COAST 16:58:45 17:06:34
  A COAST 17:15:13 17:23:23
  C ISLAND 17:35:44 17:43:39
  B ISLAND 17:52:09 18:00:25
  A ISLAND 18:08:42 18:17:01
  C COAST 18:21:50 18:29:15
  B COAST 18:38:49 18:45:15
  A COAST 18:56:07 19:00:53
  C ISLAND 19:17:11 19:20:42
`
  .trim()
  .split('\n')
  .map((row) => row.trim().split(' '))
  .map(([sat, site, start, end]) => contact(sat, site, start, end));

const expectFeasible = (schedule: Contact[], candidates: Contact[], gapS: number): void => {
  expect(stationConflicts(schedule, gapS)).toEqual([]);
  for (const s of schedule) {
    expect(candidates.some((c) => c.craft === s.craft && c.site === s.site && c.startMs <= s.startMs && c.endMs >= s.endMs)).toBe(true);
    expect(schedule.some((o) => o !== s && o.craft === s.craft && o.startMs < s.endMs && s.startMs < o.endMs)).toBe(false);
  }
};

describe('contact plan', () => {
  it('meets the reference answer for the daily contact plan scenario', () => {
    const plan = buildContactPlan(
      KEY,
      ['A', 'B', 'C'],
      inputs({
        needMb: new Map([
          ['A', 540],
          ['B', 540],
          ['C', 680],
        ]),
      })
    );
    const [a, b, c] = plan.crafts;

    expect(KEY).toHaveLength(34);
    expect(plan.conflicts).toEqual([]);
    expectFeasible(plan.schedule, KEY, 30);
    expect([a.availableS, b.availableS, c.availableS]).toEqual([4467, 4632, 4831]);
    expect([a.shortfallMb, b.shortfallMb]).toEqual([0, 0]);
    expect(c.scheduledS).toBe(4831);
    expect(c.shortfallMb).toBeCloseTo(76.13, 1);
  });

  it('reports overlaps and short setup gaps at one station, not between stations or for one spacecraft', () => {
    const conflicts = stationConflicts(
      [
        contact('A', 'R', '00:00:00', '00:10:00'),
        contact('B', 'R', '00:08:00', '00:18:00'),
        contact('C', 'R', '00:18:10', '00:25:00'),
        contact('C', 'R', '00:25:05', '00:30:00'),
        contact('A', 'S', '00:18:00', '00:20:00'),
      ],
      30
    );

    expect(conflicts.map((c) => [c.first.craft, c.second.craft, c.gapS])).toEqual([
      ['A', 'B', -120],
      ['B', 'C', 10],
    ]);
  });

  it('finds a conflict that a long contact has with a later one', () => {
    const conflicts = stationConflicts([contact('GEO', 'R', '00:00:00', '20:00:00'), contact('A', 'S', '01:00:00', '01:10:00'), contact('B', 'R', '02:00:00', '02:10:00')], 30);

    expect(conflicts).toHaveLength(1);
  });

  it('shares one station between overlapping spacecraft and keeps the setup gap', () => {
    const both = [contact('A', 'R', '00:00:00', '00:20:00'), contact('B', 'R', '00:00:00', '00:20:00')];
    const plan = buildContactPlan(
      both,
      ['A', 'B'],
      inputs({
        needMb: new Map([
          ['A', 60],
          ['B', 60],
        ]),
      })
    );

    expectFeasible(plan.schedule, both, 30);
    expect(plan.crafts.map((o) => o.shortfallMb)).toEqual([0, 0]);
  });

  it('leaves a contested contact to the spacecraft that cannot do without it', () => {
    // B is longest at A's only contact, but can meet its need elsewhere.
    const at = (craft: string, site: string, startS: number, endS: number) => ({ craft, site, startMs: startS * 1000, endMs: endS * 1000 });
    const contacts = [at('B', 'X', 0, 500), at('A', 'X', 100, 500), at('B', 'Y', 1000, 1400)];
    const plan = buildContactPlan(contacts, ['B', 'A'], {
      setupGapS: 30,
      rateMbps: 8,
      needMb: new Map([
        ['A', 400],
        ['B', 400],
      ]),
      minContactS: 60,
    });

    expect(plan.crafts.map((o) => [o.craft, o.shortfallMb])).toEqual([
      ['B', 0],
      ['A', 0],
    ]);
    expect(plan.schedule.map((c) => [c.craft, c.site])).toEqual([
      ['A', 'X'],
      ['B', 'Y'],
    ]);
  });

  it('does not book one spacecraft at two stations at once', () => {
    const both = [contact('A', 'R', '00:00:00', '00:10:00'), contact('A', 'S', '00:05:00', '00:15:00')];
    const plan = buildContactPlan(both, ['A'], inputs());

    expectFeasible(plan.schedule, both, 30);
    expect(plan.crafts[0]).toMatchObject({ scheduledS: 900, availableS: 900, needMb: null, shortfallMb: null });
  });

  it('ignores contacts under the minimum length and spacecraft without passes', () => {
    const plan = buildContactPlan([contact('A', 'R', '00:00:00', '00:02:00')], ['A', 'Z'], inputs({ needMb: new Map([['Z', 10]]) }));

    expect(plan.schedule).toEqual([]);
    expect(plan.crafts[1].shortfallMb).toBe(10);
  });

  it('takes the volume from the exact time, not from whole seconds', () => {
    const plan = buildContactPlan([{ craft: 'A', site: 'R', startMs: 0, endMs: 1500 }], ['A'], inputs({ rateMbps: 800, minContactS: 0, needMb: new Map([['A', 200]]) }));

    expect(plan.crafts[0]).toMatchObject({ scheduledS: 2, scheduledMb: 150, availableMb: 150, shortfallMb: 50 });
  });

  it('reports no volume or shortfall without a data rate', () => {
    const plan = buildContactPlan([contact('A', 'R', '00:00:00', '00:10:00')], ['A'], inputs({ rateMbps: 0, needMb: new Map([['A', 5]]) }));

    expect(plan.crafts[0]).toMatchObject({ scheduledS: 600, scheduledMb: 0, shortfallMb: null });
  });
});

describe('contact time and gaps', () => {
  it('matches the reference time and longest gap for the site choice scenario', () => {
    const h = (hms: string, day = 0): number => at(hms) + day * DAY;
    const ridge = (
      [
        [h('09:57:52'), h('10:07:13')],
        [h('22:00:15'), h('22:09:22')],
        [h('23:39:15'), h('23:45:06')],
        [h('09:02:52', 1), h('09:11:06', 1)],
        [h('10:41:05', 1), h('10:48:21', 1)],
        [h('22:42:07', 1), h('22:51:32', 1)],
      ] as const
    ).map(([startMs, endMs]) => ({ craft: 'P', site: 'RIDGE', startMs, endMs }));
    const [row] = computeCoverage(ridge, ['P'], ['RIDGE'], { startMs: 0, endMs: 2 * DAY });

    expect(row.contacts).toBe(6);
    expect(row.contactS).toBe(2954);
    expect((row.gapEndMs - row.gapStartMs) / 1000).toBe(42_826);
    expect(row.gapStartMs).toBe(h('10:48:21', 1));
  });

  it('counts simultaneous contacts once and lists each site, each pair and all sites', () => {
    const rows = computeCoverage(
      [contact('A', 'R', '01:00:00', '01:10:00'), contact('A', 'S', '01:05:00', '01:15:00'), contact('A', 'T', '12:00:00', '12:10:00')],
      ['A'],
      ['R', 'S', 'T'],
      { startMs: 0, endMs: DAY }
    );

    expect(rows.map((r) => r.sites.join('+'))).toEqual(['R', 'S', 'T', 'R+S', 'R+T', 'S+T', 'R+S+T']);
    expect(rows[3]).toMatchObject({ contacts: 2, contactS: 900, gapStartMs: at('01:15:00'), gapEndMs: DAY });
    expect(rows[6]).toMatchObject({ contacts: 3, contactS: 1500 });
  });

  it('merges touching spans and preserves a one-millisecond gap', () => {
    const spans = [{ startMs: 10, endMs: 20 }, { startMs: 21, endMs: 30 }, { startMs: 0, endMs: 10 }];
    expect(mergeSpans(spans)).toEqual([{ startMs: 0, endMs: 20 }, { startMs: 21, endMs: 30 }]);
    expect(spans[2]).toEqual({ startMs: 0, endMs: 10 });
  });

  it('counts only what is inside the window', () => {
    const at = (startMs: number, endMs: number): Contact => ({ craft: 'A', site: 'R', startMs, endMs }), window = { startMs: 0, endMs: 100_000 };

    const other = { ...at(0, 100_000), craft: 'B' };
    expect(computeCoverage([other, at(20_000, 30_000)], ['A'], ['R'], window)[0])
      .toMatchObject({ contacts: 1, contactS: 10, gapStartMs: 30_000, gapEndMs: 100_000 });
    expect(computeCoverage([at(-5000, 0), at(100_000, 110_000)], ['A'], ['R'], window)[0])
      .toMatchObject({ contacts: 0, contactS: 0, gapStartMs: 0, gapEndMs: 100_000 });
    expect(computeCoverage([at(200_000, 210_000)], ['A'], ['R'], window)[0]).toMatchObject({ contacts: 0, contactS: 0, gapStartMs: 0, gapEndMs: 100_000 });
    expect(computeCoverage([at(-5000, 10_000), at(90_000, 120_000)], ['A'], ['R'], window)[0]).toMatchObject({ contacts: 2, contactS: 20, gapStartMs: 10_000, gapEndMs: 90_000 });
  });

  it('gives the whole window as the gap when there is no contact', () => {
    expect(computeCoverage([], ['A'], ['R'], { startMs: 0, endMs: DAY })).toEqual([{ craft: 'A', sites: ['R'], contacts: 0, contactS: 0, gapStartMs: 0, gapEndMs: DAY }]);
  });
});
