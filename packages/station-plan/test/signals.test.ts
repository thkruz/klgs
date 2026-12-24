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

  it('of an amplifier before another one still hold', () => {
    /** A driver before the amplifier, which has no protection of its own. 100 W = 50 dBm. */
    const withDriver = (outputLimitDbm: number | null) => checkChanged((d) => {
      const find = (list: { id: string }[], id: string): any => list.find((x) => x.id === id);
      const ports = structuredClone(d.models.combiner.ports).slice(0, 1), rf = ports[0].frequencyMHz;
      d.models.driver = { kind: 'high-power-amplifier', ports: [coax('IN', 'in', 'RF', rf, { levelDbm: level(-60, 20), damageDbm: 30 }), coax('OUT', 'out', 'RF', rf)], paths: [gain('IN', 'OUT', 0, 0, { saturationDbm: 5 })] };
      d.units.push({ id: 'driver', model: 'driver', settings: { outputLimitDbm } });
      const t5 = find(d.links, 'T5');
      d.links.push({ ...t5, id: 'after driver', from: { unit: 'driver', port: 'OUT' }, to: t5.to });
      t5.to = { unit: 'driver', port: 'IN' };
      Object.assign(find(d.units, 'amplifier').settings, { outputLimitDbm: null, tripDbm: null });
      find(d.models.guide.ports, 'A').powerRating = watt(100);
    }).filter((f) => f.code === 'rating-below-amplifier');
    expect(withDriver(null).map((f) => f.severity)).toEqual(['error']);
    expect(withDriver(-20)).toMatchObject([{ severity: 'warning', units: ['run', 'driver', 'amplifier'], values: { reliesOn: ['outputLimitDbm'], outputLimitDbm: -20 } }]);
  });

  it('are certain when only the levels and losses before the amplifier are unknown', () => {
    for (const loss of [1, null]) {
      const found = checkChanged((d) => {
        d.links.find((l: { id: string }) => l.id === 'T5').lossDb = loss;
        d.models.modem.ports.find((p: { id: string }) => p.id === 'TX').levelDbm = null;
        for (const m of ['amplifier', 'mixer']) for (const p of d.models[m].paths) p.saturationDbm = null;
        delete d.units.find((u: { id: string }) => u.id === 'modem 1').settings.powerDbm;
        d.models.guide.ports.find((p: { id: string }) => p.id === 'A').powerRating = watt(100);
        Object.assign(d.units.find((u: { id: string }) => u.id === 'amplifier').settings, { outputLimitDbm: null, tripDbm: 52 });
      });
      expect(found.filter((f) => f.code === 'trip-above-rating').map((f) => f.severity)).toEqual(['error']);
    }
  });
});

it('does not follow a loop of links for ever and says where it is', () => {
  const ring = [
    addModel('booster', { kind: 'line-amplifier', ports: [coax('IN', 'in', 'IF', [950, 1450], { damageDbm: 10, damageBasis: 'stated' }), coax('OUT', 'out', 'IF', [950, 1450])], paths: [gain('IN', 'OUT', 10, 10)] }),
    addUnit('booster 1', 'booster'), addUnit('booster 2', 'booster'), addLink('B1', 'booster 1:OUT', 'booster 2:IN', 'IF'), addLink('B2', 'booster 2:OUT', 'booster 1:IN', 'IF'),
  ];
  expect(added(...ring).filter((f) => f.severity !== 'info').map(line)).toEqual(['error no-path booster 1:IN', 'error no-path booster 2:IN']);
  expect(added(...ring).filter((f) => f.values.missing === 'levelInLoop').map((f) => f.code)).toContain('value-unknown');
  // With a saturation power the high end is known, and only the low end needs the level in the loop.
  const low = [...ring, setGain('booster', 'IN', 'OUT', { saturationDbm: 5 }), setPort('booster', 'IN', { levelDbm: level(-60, 8) })];
  expect(added(...low).filter((f) => f.values.missing === 'levelInLoop').map((f) => f.values.neededAt)).toEqual([['booster 1:IN', 'booster 2:IN']]);
});

it('refuses a switch position that the model does not have', () => {
  const positions = [setGain('combiner', 'IN 1', 'OUT', { position: '1' }), setGain('combiner', 'IN 2', 'OUT', { position: '2' })];
  expect(errors(...positions, setUnit('combiner', { position: '1' }))).toEqual([]);
  expect(errors(...positions, setUnit('combiner', { position: '3' }))).toEqual(['setting-out-of-range combiner']);
  expect(lines(setUnit('combiner', { position: '1' }))).toEqual(['info value-unknown position combiner']);
});

describe('a single frequency', () => {
  it('fits a range that ends there', () => {
    const clock = (frequencyMHz: number[]) => errors(...['1', '2', '3', '4'].map((p) => setPort('clock', p, { frequencyMHz })));
    expect(clock([5, 10])).toEqual([]);
    expect(clock([1, 10])).toEqual([]);
    expect(clock([5, 9.9])).toHaveLength(4);
  });
  it('fits after a converter', () => {
    // As floating point numbers, 13050.05 + 1000.05 is less than 14050.1.
    const run = (used?: number[]) => checkChanged((d) => {
      d.models.mixer.loMHz = 13050.05;
      d.models.mixer.ports[1].frequencyMHz = [14050.1, 14500];
      if (used) { d.units[0].settings.frequencyMHz = used; d.units[1].settings = { frequencyMHz: used }; } else d.models.modem.ports[0].frequencyMHz = [1000.05, 1000.05];
    }).filter((f) => f.severity === 'error').map(line);
    expect(run()).toEqual([]);
    expect(run([1000.05, 1036])).toEqual([]);
  });
});

it('a wrong oscillator is a warning until the frequency in use is stated', () => {
  const lo = (used?: number[]) => changed((d) => { d.models.mixer.loMHz = 12750; d.links = d.links.filter((l: Loose) => !['T2', 'T4', 'C4'].includes(l.id)); d.feeds = []; if (used) d.units[0].settings.frequencyMHz = used; }).filter((l) => l.includes('converter 1'));
  expect(lo()).toEqual(['warning frequency-range-clipped converter 1:RF']);
  expect(lo([1300, 1336])).toEqual(['info frequency-range-clipped converter 1:RF']);
  expect(lo([1000, 1036])).toEqual(['error frequency-range-mismatch converter 1:RF']);
});

it('a trip below the lowest output is a warning without an output limit', () => {
  // Drive of -17 dBm at the lowest, and 50 dB of gain: 33 dBm.
  const trip = (tripDbm: number, more: object = {}) => check(setUnit('amplifier', { outputLimitDbm: null, tripDbm, ...more }));
  expect(only('trip-below-limit', trip(20))).toMatchObject({ severity: 'warning', units: ['amplifier'], values: { tripDbm: 20, lowestDbm: 33 } });
  expect(trip(33).filter((f) => f.code === 'trip-below-limit')).toEqual([]);
  expect(only('trip-below-limit', trip(20, { outputLimitDbm: 50, levelControl: false })).values.lowestDbm).toBe(33);
  expect(added(setUnit('amplifier', { outputLimitDbm: null, tripDbm: 20 }), setGain('amplifier', 'IN', 'OUT', { gainDb: null })).map(line)).toContain('info value-unknown gainDb amplifier:OUT');
});

describe('a setting without an effect', () => {
  it.each([
    ['run', { outputLimitDbm: 40 }], ['run', { tripDbm: 40 }], ['run', { levelControl: false }], ['converter 1', { powerDbm: -10 }], ['converter 1', { frequencyMHz: [1000, 1036] }], ['modem 1', { loMHz: 100 }],
  ])('%s %j', (unit, settings) => {
    const setting = Object.keys(settings)[0];
    expect(only('setting-without-effect', check(setUnit(unit, settings)))).toMatchObject({ severity: 'warning', units: [unit], values: { setting } });
  });
  it('is not one that acts, also on a spare without links', () => {
    expect(warnings(addUnit('modem 3', 'modem', { settings: { role: 'spare', powerDbm: -12, frequencyMHz: [1000, 1036] } }), setUnit('clock', { powerDbm: 6, frequencyMHz: [10, 10] }), setUnit('converter 1', { loMHz: 13050 }))).toEqual([]);
  });
});

it('a block upconverter converts and has the protections of an amplifier', () => {
  const block = (settings: object, more: (d: Loose) => void = () => {}) => checkChanged((d) => {
    d.models.block = { kind: 'block-upconverter', loMHz: 13050, inverting: false,
      ports: [coax('IF', 'in', 'IF', [950, 1450], { levelDbm: level(-40, 0), damageDbm: 10, damageBasis: 'stated' }), guide('OUT', 'out', [14000, 14500]), d.models.mixer.ports[2]], paths: [gain('IF', 'OUT', 50, 65, { saturationDbm: 53 })] };
    d.units = d.units.filter((u: Loose) => !['converter 1', 'converter 2', 'combiner', 'amplifier', 'modem 2'].includes(u.id));
    d.units.push({ id: 'block', model: 'block', settings, settingsBasis: { outputLimitDbm: 'stated', tripDbm: 'stated' } });
    d.links = d.links.filter((l: Loose) => !['T1', 'T2', 'T3', 'T4', 'T5', 'W1', 'C2', 'C3', 'C4', 'R4'].includes(l.id));
    d.links.push(addLink('B1', 'modem 1:TX', 'block:IF', 'IF').link, addLink('B2', 'block:OUT', 'run:A', 'waveguide', 0).link, addLink('B3', 'clock:3', 'block:REF', '10MHz').link);
    d.feeds = []; d.redundancy = [];
    more(d);
  }).filter((f) => f.severity !== 'info');
  const rated = (watts: number) => (d: Loose) => { d.models.guide.ports[0].powerRating.watts = watts; };
  expect(block({ outputLimitDbm: 50, tripDbm: 52 })).toEqual([]);
  expect(block({ outputLimitDbm: 50, tripDbm: 52 }, rated(180))).toMatchObject([{ code: 'rating-below-amplifier', severity: 'warning', values: { worstDbm: 53, reliesOn: ['outputLimitDbm', 'tripDbm'] } }]);
  expect(block({ outputLimitDbm: 50, tripDbm: 52 }, rated(150)).map(line)).toEqual(['error trip-above-rating run:A']);
  expect(block({ outputLimitDbm: 50 }, rated(99)).map(line)).toEqual(['error rating-below-limit run:A']);
  expect(block({}, (d) => { d.units[0].settings.frequencyMHz = [1000, 1036]; d.models.guide.ports[0].frequencyMHz = [14100, 14500]; }).map(line)).toContain('error frequency-range-mismatch run:A');
  expect(block({}, (d) => { d.models.modem.ports[0].signalClass = 'RF'; }).map(line)).toContain('error chain-order modem 1:TX, block:IF');
});

it('an antenna feed with a port of one direction does not work in the other', () => {
  expect(errors(setPort('dish', 'FEED', { direction: 'in' }))).toEqual(['no-path front end:IN', 'no-path modem 1:RX', 'no-path modem 2:RX']);
  expect(errors(setPort('dish', 'FEED', { direction: 'out' }))).toEqual(['no-path modem 1:TX', 'no-path modem 2:TX']);
});

describe('a level through a loss that is not known', () => {
  const loose = [removeLink('T5'), addLink('T5', 'combiner:OUT', 'amplifier:IN', 'RF', null)];
  it('is a warning that names the loss', () => {
    const f = only('level-over-limit', check(...loose, setPort('amplifier', 'IN', { damageDbm: 7.5 })));
    expect(f).toMatchObject({ severity: 'warning', values: { lossCountedAsZero: ['link T5'] } });
    expect(f.values).not.toHaveProperty('reliesOn');
  });
  it('is an error when the other signals are too much without it', () => {
    // One chain alone gives 5 dBm before the cable, and 4 dBm after it.
    const open = [removeLink('T3'), addLink('T3', 'converter 1:RF', 'combiner:IN 1', 'RF', null)];
    expect(errors(...open, setPort('amplifier', 'IN', { damageDbm: 3.9 }))).toEqual(['level-over-limit amplifier:IN']);
    expect(errors(...open, setPort('amplifier', 'IN', { damageDbm: 4.1 }))).toEqual([]);
    expect(warnings(...open, setPort('amplifier', 'IN', { damageDbm: 4.1 }))).toEqual(['level-over-limit amplifier:IN']);
  });
  it('before an amplifier does not excuse its full power', () => {
    expect(errors(...loose, setUnit('amplifier', { outputLimitDbm: null, tripDbm: null }), setPort('guide', 'A', { powerRating: watt(180) }))).toEqual(['rating-below-amplifier run:A']);
  });
  it('after an amplifier makes a rating a warning', () => {
    const f = check(setUnit('amplifier', { outputLimitDbm: null, tripDbm: null }), setGain('guide', 'A', 'B', { gainDb: null }), setPort('dish', 'FEED', { powerRating: watt(150) }));
    expect(only('rating-below-amplifier', f)).toMatchObject({ severity: 'warning', ports: ['dish:FEED'], values: { lossCountedAsZero: ['run:A to B'] } });
  });
});
