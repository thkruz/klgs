import { describe, expect, it } from 'vitest';
import { added, check, checkChanged, coax, errors, gain, guide, level, line, lines, notInHealthy, only, removeLink, addLink, addModel, addUnit, setGain, setPort, setUnit, warnings, watt } from './hilltop';

type Loose = Record<string, any>;
const changed = (change: (d: Loose) => void) => notInHealthy(checkChanged(change)).map(line);

describe('frequencies', () => {
  const wide = setPort('modem', 'TX', { frequencyMHz: [900, 1600] });

  it('that fit only in part are a warning until the frequency in use is stated', () => {
    expect(lines(wide)).toEqual(['warning frequency-range-mismatch converter 1:IF', 'warning frequency-range-mismatch converter 2:IF']);
    expect(lines(wide, setUnit('modem 1', { frequencyMHz: [1000, 1036] }))).toEqual(['warning frequency-range-mismatch converter 2:IF', 'info frequency-range-mismatch converter 1:IF']);
    expect(errors(wide, setUnit('modem 1', { frequencyMHz: [1430, 1466] }))).toEqual(['frequency-range-mismatch converter 1:IF']);
  });

  it('that only touch do not fit', () => {
    expect(errors(setPort('modem', 'TX', { frequencyMHz: [500, 950] }))).toEqual(['frequency-range-mismatch converter 1:IF', 'frequency-range-mismatch converter 2:IF']);
  });

  it('in use are followed through a converter', () => {
    // 1100 MHz comes out at 14150, and this amplifier starts at 14200.
    const high = setPort('amplifier', 'IN', { frequencyMHz: [14200, 14500] });
    const f = only('frequency-range-mismatch', check(high, setUnit('modem 1', { frequencyMHz: [1100, 1136] }), setUnit('modem 2', { frequencyMHz: [1200, 1236] })).filter((x) => x.severity === 'error'));
    expect(f).toMatchObject({ ports: ['amplifier:IN'], values: { sources: ['modem 1:TX'], inUseMHz: [14150, 14186] } });
  });

  it('in use must be frequencies that the source has', () => {
    expect(errors(setUnit('modem 1', { frequencyMHz: [1500, 1536] }))).toEqual(['setting-out-of-range modem 1']);
    expect(added(setUnit('modem 1', { frequencyMHz: [1000, 1036] }))).toEqual([]);
  });

  it('cannot be checked without the values of the converter', () => {
    expect(lines(setPort('mixer', 'RF', { frequencyMHz: null }))).toEqual(['info value-unknown frequencyMHz converter 1:RF', 'info value-unknown frequencyMHz converter 2:RF']);
    expect(changed((d) => { d.models['front end'].loMHz = null; })).toEqual(['info value-unknown loMHz front end:OUT']);
    expect(changed((d) => { d.models['front end'].inverting = null; })).toEqual(['info value-unknown inverting front end:OUT']);
  });
});

describe('links in both directions', () => {
  const KU = [10950, 14500];
  const elbow = (from: string, to: string, direction = 'bidirectional') => [
    addModel('elbow', { kind: 'waveguide', ports: ['A', 'B'].map((id) => guide(id, direction, KU, { powerRating: watt(300) })), paths: [gain('A', 'B', -0.1, -0.1), gain('B', 'A', -0.1, -0.1)] }),
    addUnit('elbow 1', 'elbow'), addUnit('elbow 2', 'elbow'), removeLink('W3'),
    addLink('E1', 'diplexer:COMMON', 'elbow 1:A', 'waveguide', 0), addLink('E2', from, to, 'waveguide', 0), addLink('E3', 'elbow 2:B', 'dish:FEED', 'waveguide', 0),
  ];

  it('carry transmit and receive, in whatever order the link is written', () => {
    expect(added(...elbow('elbow 1:B', 'elbow 2:A')).filter((f) => f.severity !== 'info')).toEqual([]);
    expect(added(...elbow('elbow 2:A', 'elbow 1:B')).filter((f) => f.severity !== 'info')).toEqual([]);
  });

  it('do not add up the same signal again', () => {
    // 53 dBm less 0.5, 0.3 and two times 0.1 is 52 dBm = 158.489 W at the horn.
    const horn = (w: number) => errors(...elbow('elbow 1:B', 'elbow 2:A'), setUnit('amplifier', { outputLimitDbm: null, tripDbm: null }), setPort('dish', 'FEED', { powerRating: watt(w) }));
    expect(horn(158.5)).toEqual([]);
    expect(horn(158.4)).toEqual(['rating-below-amplifier dish:FEED']);
  });

  it('can be stated on the link', () => {
    const run = (bidirectional: boolean) => checkChanged((d) => {
      for (const p of d.models.injector.ports.slice(0, 2)) p.direction = p.id === 'LNB' ? 'in' : 'bidirectional';
      d.models.splitter.ports[0].direction = null;
      Object.assign(d.links.find((l: { id: string }) => l.id === 'R2'), { from: { unit: 'splitter', port: 'IN' }, to: { unit: 'injector', port: 'IF' }, bidirectional });
    }).filter((f) => f.severity === 'error').map(line);
    expect(run(true)).toEqual([]);
    expect(run(false)).toEqual(['error no-path modem 1:RX', 'error no-path modem 2:RX']);
  });
});

describe('assumed values', () => {
  const assumed = (...patch: Parameters<typeof check>) => added(...patch).filter((f) => f.code === 'assumed-value');

  it('are named once for a port when a level check passes on them', () => {
    const f = assumed(setGain('combiner', 'IN 1', 'OUT', { basis: { gainDb: 'assumed' } }));
    expect(f).toMatchObject([{ severity: 'info', ports: ['amplifier:IN'], values: { assumed: [{ port: 'combiner:OUT', value: 'gainDb', basis: 'assumed' }] } }]);
  });

  it('are also the loss, the saturation, the limit of the port, the source level, and the protections', () => {
    const names = (findings: ReturnType<typeof assumed>) => [...new Set(findings.flatMap((f) => (f.values.assumed as Loose[]).map((a) => a.value)))];
    expect(names(notInHealthy(checkChanged((d) => { d.links[4].lossBasis = 'assumed'; })).filter((f) => f.code === 'assumed-value'))).toEqual(['lossDb']);
    expect(names(assumed(setGain('amplifier', 'IN', 'OUT', { basis: { gainDb: 'stated', saturationDbm: 'assumed' } })))).toEqual(['saturationDbm']);
    expect(names(assumed(setPort('modem', 'TX', { levelDbm: { ...level(-20, -10), basis: 'assumed' } })))).toEqual(['levelDbm.max', 'levelDbm.min']);
    expect(names(assumed(setPort('guide', 'A', { powerRating: { ...watt(300), basis: 'assumed' } })))).toEqual(['powerRating']);
    const unsaid = checkChanged((d) => { delete d.units.find((u: { id: string }) => u.id === 'amplifier').settingsBasis; d.models.dish.ports[0].powerRating.watts = 162; });
    expect(only('rating-below-amplifier', unsaid).values.assumed).toEqual([
      { unit: 'amplifier', value: 'outputLimitDbm', basis: 'not-stated' }, { unit: 'amplifier', value: 'tripDbm', basis: 'not-stated' },
    ]);
  });

  it('do not matter where a check fails for certain', () => {
    expect(assumed()).toEqual([]);
  });
});

describe('ratings', () => {
  const run = (powerRating: object) => setPort('guide', 'A', { powerRating });

  it('of an unstated kind or basis are not known', () => {
    expect(added(run({ ...watt(300), kind: 'not-stated' }))).toMatchObject([{ code: 'rating-unknown', severity: 'info', ports: ['run:A'], values: { missing: 'powerRating.kind' } }]);
    expect(added(run({ ...watt(300), basis: 'not-stated' }))).toMatchObject([{ code: 'rating-unknown', severity: 'info', ports: ['run:A'], values: { missing: 'powerRating.basis' } }]);
  });

  it('that are too low are too low for every kind', () => {
    for (const kind of ['not-stated', 'peak']) expect(lines(run({ ...watt(90), kind }))).toEqual(['error rating-below-limit run:A']);
  });

  it('count for an output port too', () => {
    expect(errors(setUnit('amplifier', { outputLimitDbm: null, tripDbm: null }), setPort('guide', 'B', { powerRating: watt(100) }))).toEqual(['rating-below-amplifier run:B']);
  });

  it('cannot be compared with a power that is not known', () => {
    const open = [setUnit('amplifier', { outputLimitDbm: null, tripDbm: null }), setGain('amplifier', 'IN', 'OUT', { saturationDbm: null, gainDb: null })];
    expect(added(...open).filter((f) => f.values.missing === 'gainDb')).toMatchObject([{ ports: ['amplifier:OUT'] }]);
    expect(errors(...open)).toEqual([]);
  });

  it('are compared with the highest level of a port when it has no damage level', () => {
    const f = only('level-over-limit', check(setPort('amplifier', 'IN', { damageDbm: null, levelDbm: level(-30, 7) })));
    expect(f.values).toMatchObject({ limit: 'levelDbm.max', limitDbm: 7 });
  });
});

describe('the protections of an amplifier', () => {
  const limits = (outputLimitDbm: number | null, tripDbm: number | null, more: object = {}) => setUnit('amplifier', { outputLimitDbm, tripDbm, ...more });
  // 180 W = 52.5527 dBm. The amplifier saturates at 53 dBm.
  const run = (w: number) => setPort('guide', 'A', { powerRating: watt(w) });

  it('are named only when they protect the part', () => {
    const f = only('rating-below-amplifier', check(run(180), limits(52.8, 52)));
    expect(f).toMatchObject({ severity: 'warning', values: { reliesOn: ['tripDbm'], outputLimitDbm: 52.8, tripDbm: 52 } });
  });

  it('do not work against each other', () => {
    expect(warnings(limits(50, 49))).toEqual(['trip-below-limit amplifier']);
    expect(warnings(limits(50, 50))).toEqual([]);
    expect(warnings(limits(50, 49, { levelControl: false }))).toEqual([]);
  });

  it('are only the trip when the level control is off', () => {
    expect(lines(run(180), limits(50, null))).toEqual(['warning rating-below-amplifier run:A']);
    expect(lines(run(180), limits(50, null, { levelControl: false }))).toEqual(['error rating-below-amplifier run:A']);
    const f = only('rating-below-amplifier', check(run(180), limits(50, 52, { levelControl: false })));
    expect(f).toMatchObject({ severity: 'warning', values: { reliesOn: ['tripDbm'] } });
  });

  it('do not excuse a trip above the rating with a limit below it', () => {
    // 150 W = 51.7609 dBm.
    expect(errors(run(150), limits(50, 52))).toEqual(['trip-above-rating run:A']);
  });
});

it('does not follow a loop of links for ever and says where it is', () => {
  const ring = [
    addModel('booster', { kind: 'line-amplifier', ports: [coax('IN', 'in', 'IF', [950, 1450], { damageDbm: 10, damageBasis: 'stated' }), coax('OUT', 'out', 'IF', [950, 1450])], paths: [gain('IN', 'OUT', 10, 10)] }),
    addUnit('booster 1', 'booster'), addUnit('booster 2', 'booster'), addLink('B1', 'booster 1:OUT', 'booster 2:IN', 'IF'), addLink('B2', 'booster 2:OUT', 'booster 1:IN', 'IF'),
  ];
  expect(added(...ring).filter((f) => f.severity !== 'info').map(line)).toEqual(['error no-path booster 1:IN', 'error no-path booster 2:IN']);
  expect(added(...ring).filter((f) => f.values.missing === 'levelInLoop').map((f) => f.code)).toContain('value-unknown');
});

it('refuses a switch position that the model does not have', () => {
  const positions = [setGain('combiner', 'IN 1', 'OUT', { position: '1' }), setGain('combiner', 'IN 2', 'OUT', { position: '2' })];
  expect(errors(...positions, setUnit('combiner', { position: '1' }))).toEqual([]);
  expect(errors(...positions, setUnit('combiner', { position: '3' }))).toEqual(['setting-out-of-range combiner']);
  expect(lines(setUnit('combiner', { position: '1' }))).toEqual(['info value-unknown position combiner']);
});
