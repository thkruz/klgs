import { describe, expect, it } from 'vitest';
import { checkStation, CODES, countFindings, readStationPlan, type FindingCode } from '../src/index';
import { added, addLink, at, check, checkChanged, coax, description, errors, gain, hilltop, only, place, removeLink, setGain, setPort, setUnit, warnings, watt } from './hilltop';

type Patch = Parameters<typeof check>[number];

it('finds no error, no warning and nothing unknown in a healthy station', () => {
  expect(check().filter((f) => f.severity !== 'info')).toEqual([]);
  expect(check().filter((f) => f.code === 'value-unknown' || f.code === 'rating-unknown')).toEqual([]);
});

/** Wrong stations with their complete list of errors. */
const wrong: [FindingCode, string, Patch[], string[]][] = [
  ['unknown-end', 'a unit that does not exist', [removeLink('R4'), addLink('R4', 'splitter:OUT 2', 'modem 9:RX', 'IF')], ['splitter:OUT 2']],
  ['connector-mismatch', 'a cable that does not fit the port', [setPort('injector', 'IF', { connector: 'N' })], ['injector:IF, splitter:IN']],
  ['connector-mismatch', 'two flanges of different sizes', [setPort('dish', 'FEED', { connector: 'WR-62' })], ['diplexer:COMMON, dish:FEED']],
  ['gender-mismatch', 'a plug on a plug', [setPort('injector', 'IF', { gender: 'male' })], ['injector:IF, splitter:IN']],
  ['signal-class-mismatch', 'a reference on a serial port', [setPort('modem', 'REF', { signalClass: 'serial', ref10MHz: null })], ['clock:1, modem 1:REF', 'clock:2, modem 2:REF']],
  ['output-to-output', 'two outputs', [setPort('combiner', 'IN 2', { direction: 'out' })], ['converter 2:RF, combiner:IN 2']],
  ['input-to-input', 'two inputs', [setPort('splitter', 'OUT 1', { direction: 'in' })], ['splitter:OUT 1, modem 1:RX']],
  ['port-used-twice', 'two sources on one input', [removeLink('T4'), addLink('T4', 'converter 2:RF', 'combiner:IN 1', 'RF')], ['combiner:IN 1']],
  ['impedance-mismatch', '75 ohm on 50 ohm', [setPort('injector', 'IF', { impedanceOhm: 75 })], ['injector:IF, splitter:IN']],
  ['required-port-open', 'an input without a link', [removeLink('T2')], ['converter 2:IF']],
  ['setting-out-of-range', 'a gain the model does not have', [setUnit('converter 1', { gainDb: 25 })], ['converter 1']],
  ['setting-out-of-range', 'an oscillator frequency the model does not have', [setUnit('converter 1', { loMHz: 12000 })], ['converter 1']],
  ['setting-out-of-range', 'a power the modem does not have', [setUnit('modem 1', { powerDbm: 0 })], ['modem 1']],
  ['no-path', 'a transmitter that ends at the combiner', [removeLink('T3')], ['modem 1:TX']],
  ['no-path', 'receivers without a signal', [removeLink('R2')], ['modem 1:RX', 'modem 2:RX']],
  ['frequency-range-mismatch', 'a converter that makes frequencies its output does not pass', [{ op: 'setPort', model: 'front end', port: 'OUT', values: { frequencyMHz: [2000, 2500] } }], ['front end:OUT']],
  ['frequency-range-mismatch', 'an input for other frequencies', [setPort('splitter', 'IN', { frequencyMHz: [1500, 1800] })], ['splitter:IN']],
  ['impossible-value', 'a passive part with gain', [setGain('guide', 'A', 'B', { gainDb: { min: 0.5, max: 0.5 } })], ['run:B']],
  ['impossible-value', 'a saturation power below the rated output', [setGain('amplifier', 'IN', 'OUT', { ratedOutputDbm: 54 })], ['amplifier:OUT']],
  ['level-over-limit', 'an input that takes less than arrives', [setPort('amplifier', 'IN', { damageDbm: 5, levelDbm: { min: -30, max: 5, basis: 'stated' } })], ['amplifier:IN']],
  ['level-below-need', 'an input that needs more than can arrive', [setPort('modem', 'RX', { levelDbm: { min: -25, max: 0, basis: 'stated' } })], ['modem 1:RX', 'modem 2:RX']],
  ['rating-below-amplifier', 'a rating with no protection', [setUnit('amplifier', { outputLimitDbm: null, tripDbm: null }), setPort('dish', 'FEED', { powerRating: watt(150) })], ['dish:FEED']],
  ['rating-below-limit', 'an output limit above a rating', [setPort('dish', 'FEED', { powerRating: watt(75) })], ['dish:FEED']],
  ['trip-above-rating', 'a trip above a rating', [setPort('dish', 'FEED', { powerRating: watt(120) })], ['dish:FEED']],
  ['dc-voltage-mismatch', 'a supply below the need', [setPort('injector', 'LNB', { dc: { role: 'supplies', volts: 12 } })], ['front end:OUT, injector:LNB']],
  ['dc-supply-missing', 'an LNB without a supply', [setPort('injector', 'LNB', { dc: { role: 'blocks' } })], ['front end:OUT']],
  ['dc-into-port', 'a supply on a port that takes no DC', [setPort('injector', 'IF', { dc: { role: 'supplies', volts: 18 } })], ['splitter:IN, injector:IF']],
];

describe('wrong stations', () => {
  it.each(wrong)('%s: %s', (code, _what, patch, ports) => {
    expect(errors(...patch)).toEqual(ports.map((p) => `${code} ${p}`));
  });

  it('follows the 10 MHz reference to its origin', () => {
    // The clock becomes a distributor whose own input is open.
    const input = { ...(description().models as never as Record<string, { ports: object[] }>).modem!.ports[2]!, id: 'IN', required: false };
    const plan = description() as { models: { clock: { ports: object[]; paths?: object[] } } };
    plan.models.clock.ports.push(input);
    plan.models.clock.paths = ['1', '2', '3', '4'].map((to) => ({ from: 'IN', to, gainDb: { min: 0, max: 0 } }));
    const found = checkStation(readStationPlan(plan)).filter((f) => f.severity === 'error').map(place);
    expect(found).toEqual(['reference-missing clock:IN, converter 1:REF, converter 2:REF, modem 1:REF, modem 2:REF']);
  });

  it('chain-order: RF into an IF input', () => {
    const found = errors(setPort('modem', 'TX', { signalClass: 'RF', frequencyMHz: [14000, 14500] }));
    expect(found).toEqual(['chain-order modem 1:TX, converter 1:IF', 'chain-order modem 2:TX, converter 2:IF']);
  });

  it('chain-order: an amplifier before a converter', () => {
    const kinds = description() as { models: Record<string, { kind: string }> };
    kinds.models.modem!.kind = 'high-power-amplifier';
    const found = checkStation(readStationPlan(kinds)).filter((f) => f.severity === 'error');
    expect(found.map(place)).toEqual(['chain-order modem 1:TX, converter 1:IF', 'chain-order modem 2:TX, converter 2:IF']);
    expect(found[0]!.values.expected).toEqual(['upconverter', 'high-power-amplifier']);
  });

  it('has a wrong station for every code that can be an error', () => {
    const covered = new Set<string>([...wrong.map(([code]) => code), 'reference-missing', 'chain-order', 'feed-mismatch', 'backup-is-primary', 'required-link-missing',
      // Shown on the bench plan, in bench.test.ts.
      'power-into-analyzer', 'dc-over-current', 'rating-time-limited',
      // Shown in mains.test.ts.
      'mains-voltage-mismatch', 'ups-over-load']);
    const infos = ['open-port-linked', 'port-open', 'setting-without-effect', 'switch-cuts-off', 'frequency-range-clipped', 'trip-below-limit', 'cable-not-listed', 'dc-feed-without-load', 'shared-single-point', 'assumed-value', 'rating-unknown', 'value-unknown'];
    expect(Object.keys(CODES).filter((c) => !covered.has(c))).toEqual(infos);
  });
});

describe('levels', () => {
  it('adds the powers of both modems at the highest setting of every stage', () => {
    // Each chain: -10 dBm modem, -1 cable, +20 converter, -1 cable, -3 combiner = 5 dBm = 3.162278 mW.
    // Both: 6.324555 mW = 8.0103 dBm, and 7.0103 dBm after the cable to the amplifier.
    const f = only('level-over-limit', check(setPort('amplifier', 'IN', { damageDbm: 7, damageBasis: 'stated' })));
    expect(f.values).toMatchObject({ limit: 'damageDbm', limitDbm: 7, limitBasis: 'stated' });
    expect(f.values.worstDbm).toBeCloseTo(7.0103, 5);
    expect(f.values.overDb).toBeCloseTo(0.0103, 5);
    expect(errors(setPort('amplifier', 'IN', { damageDbm: 7.02 }))).toEqual([]);
  });

  it('takes one modem at the lowest setting of every stage for the low end', () => {
    // -20 dBm modem, -1 cable, +10 converter, -1 cable, -4 combiner, -1 cable = -17 dBm.
    const need = (min: number) => setPort('amplifier', 'IN', { levelDbm: { min, max: 10, basis: 'stated' } });
    expect(warnings(need(-17))).toEqual([]);
    const f = only('level-below-need', check(need(-16.9)));
    expect(f).toMatchObject({ severity: 'warning', ports: ['amplifier:IN'], values: { needDbm: -16.9, lowestDbm: -17 } });
  });

  it('does not let a stage put out more than its saturation', () => {
    // A modem at +20 dBm would give 39 dBm. The converter stops at 10 dBm, which is 10 - 1 - 3 = 6 dBm for each chain, 8.0103 after the sum and cable.
    const f = only('level-over-limit', check(setPort('modem', 'TX', { levelDbm: { min: -20, max: 20, basis: 'stated' } }),
      setPort('mixer', 'IF', { damageDbm: 30, levelDbm: { min: -40, max: 30, basis: 'stated' } }), setPort('amplifier', 'IN', { damageDbm: 8 })));
    expect(f.values.worstDbm).toBeCloseTo(8.0103, 5);
  });

  it('does not add two ways through one switch where they meet again', () => {
    /** The signal to the amplifier takes one of two equal ways. With `both`, a divider sends it both ways. */
    const highest = (both: boolean) => {
      const found = checkChanged((d) => {
        const rf = d.models.combiner.ports[0].frequencyMHz;
        const way = (to: string) => ({ ...gain('IN', to, 0, 0), position: both ? null : to });
        d.models.divider = { kind: both ? 'splitter' : 'switch', ports: [coax('IN', 'in', 'RF', rf), coax('A', 'out', 'RF', rf), coax('B', 'out', 'RF', rf)], paths: [way('A'), way('B')] };
        d.units.push({ id: 'divider', model: 'divider' }, { id: 'meet', model: 'combiner' });
        const t5 = d.links.find((l: { id: string }) => l.id === 'T5'), end = t5.to;
        const [a, b] = d.models.combiner.ports.filter((p: { direction: string }) => p.direction === 'in').map((p: { id: string }) => p.id);
        const link = (id: string, from: string, to: string) => ({ ...t5, id, from: { unit: from.split(':')[0], port: from.split(':')[1] }, to: { unit: to.split(':')[0], port: to.split(':')[1] } });
        t5.to = { unit: 'divider', port: 'IN' };
        d.links.push(link('way A', 'divider:A', `meet:${a}`), link('way B', 'divider:B', `meet:${b}`), { ...link('after', 'meet:OUT', 'x:y'), to: end });
        d.models.amplifier.ports.find((p: { id: string }) => p.id === 'IN').damageDbm = -90;
      });
      return Number(found.find((f) => f.code === 'level-over-limit' && f.ports.includes('amplifier:IN'))!.values.worstDbm);
    };
    expect(highest(true) - highest(false)).toBeCloseTo(3.01, 1);
  });

  it('counts one input at a time in a switch', () => {
    // Without the sum, one chain gives 5 dBm, and 4 dBm after the cable.
    const positions = [setGain('combiner', 'IN 1', 'OUT', { position: '1' }), setGain('combiner', 'IN 2', 'OUT', { position: '2' })];
    expect(errors(...positions, setPort('amplifier', 'IN', { damageDbm: 4 }))).toEqual([]);
    expect(only('level-over-limit', check(...positions, setPort('amplifier', 'IN', { damageDbm: 3 }))).values.worstDbm).toBe(4);
  });
});

describe('power after the amplifier', () => {
  // Drive of 7.0103 dBm and 60 dB would be 67 dBm. The amplifier saturates at 53 dBm = 199.526 W.
  const run = (w: number) => setPort('guide', 'A', { powerRating: watt(w) });
  const protection = (outputLimitDbm: number | null, tripDbm: number | null) => setUnit('amplifier', { outputLimitDbm, tripDbm });

  it('warns and names the protection when only the protection keeps the power below the rating', () => {
    // 180 W = 52.5527 dBm: below 53, above the trip at 52.
    const f = only('rating-below-amplifier', check(run(180)));
    expect(f).toMatchObject({ severity: 'warning', ports: ['run:A'], units: ['run', 'amplifier'], values: { reliesOn: ['outputLimitDbm', 'tripDbm'], ratingW: 180, worstDbm: 53, outputLimitDbm: 50, tripDbm: 52 } });
    expect(f.values.limitDbm).toBeCloseTo(52.5527, 4);
    expect(errors(run(180))).toEqual([]);
  });

  it('is an error without protection, with a trip above the rating and with a limit above the rating', () => {
    expect(errors(run(180), protection(null, null))).toEqual(['rating-below-amplifier run:A']);
    // 150 W = 51.7609 dBm: above the limit of 50, below the trip at 52.
    expect(errors(run(150))).toEqual(['trip-above-rating run:A']);
    // Without a trip, the limit of 50 dBm = 100 W is what counts.
    expect(errors(run(101), protection(50, null))).toEqual([]);
    expect(errors(run(99), protection(50, null))).toEqual(['rating-below-limit run:A']);
  });

  it('has nothing to say when the part takes the full power', () => {
    expect(added(run(200), protection(null, null))).toEqual([]);
    expect(added(run(199), protection(null, null)).map(place)).toEqual(['rating-below-amplifier run:A']);
  });

  it('counts the loss before a part once', () => {
    // 53 dBm less 0.5 in the run and 0.3 in the diplexer = 52.2 dBm = 165.959 W at the horn.
    const horn = (w: number) => [protection(null, null), setPort('dish', 'FEED', { powerRating: watt(w) })];
    expect(errors(...horn(166))).toEqual([]);
    expect(errors(...horn(165.9))).toEqual(['rating-below-amplifier dish:FEED']);
  });

  it('does not take a peak rating for a continuous one', () => {
    const f = only('rating-unknown', added(setPort('guide', 'A', { powerRating: { watts: 5000, kind: 'peak', basis: 'stated' } })));
    expect(f).toMatchObject({ ports: ['run:A'], values: { missing: 'powerRating.watts', peakW: 5000 } });
  });

  it('shows an assumed rating and an assumed saturation as assumed', () => {
    const f = only('rating-below-amplifier', check(setPort('guide', 'A', { powerRating: { ...watt(180), basis: 'assumed' } }),
      setGain('amplifier', 'IN', 'OUT', { basis: { saturationDbm: 'assumed' } })));
    expect(f.values).toMatchObject({ ratingBasis: 'assumed', assumed: [{ port: 'amplifier:OUT', value: 'saturationDbm', basis: 'assumed' }] });
  });
});

describe('unknown values', () => {
  it('names the port and the value once, however many checks need it', () => {
    const found = added(setPort('modem', 'TX', { levelDbm: null }));
    expect(at('error', found)).toEqual([]);
    expect(found.filter((f) => f.values.missing === 'levelDbm.max' && f.ports[0] === 'modem 1:TX')).toHaveLength(1);
    expect(found.find((f) => f.values.missing === 'levelDbm.max')!.values.neededAt).toContain('converter 1:IF');
  });

  it.each([
    ['connector', setPort('injector', 'IF', { connector: null }), 'injector:IF'],
    ['gender', setPort('injector', 'IF', { gender: null }), 'injector:IF'],
    ['impedanceOhm', setPort('injector', 'IF', { impedanceOhm: null }), 'injector:IF'],
    ['frequencyMHz', setPort('splitter', 'IN', { frequencyMHz: null }), 'splitter:IN'],
    ['dc.volts', setPort('supply', 'OUT', { dc: { role: 'supplies' } }), 'supply:OUT'],
    ['levelDbm.min', setPort('front end', 'IN', { levelDbm: { min: null, max: -40, basis: 'stated' } }), 'front end:IN'],
    ['levelDbm.max', setPort('front end', 'IN', { levelDbm: { min: -110, max: null, basis: 'stated' }, damageBasis: 'stated' }), 'front end:IN'],
    ['gainDb', setGain('splitter', 'IN', 'OUT 1', { gainDb: null }), 'splitter:OUT 1'],
  ])('%s', (missing, patch, port) => {
    const found = added(patch as Patch);
    expect(found.map((f) => f.severity).filter((s) => s !== 'info')).toEqual([]);
    expect(found.map((f) => `${f.code} ${f.values.missing} ${f.ports}`)).toEqual([`value-unknown ${missing} ${port}`]);
  });

  it('asks what a port does with DC only when DC arrives there', () => {
    const open = setPort('splitter', 'IN', { dc: null });
    expect(added(open)).toEqual([]);
    const found = added(open, setPort('injector', 'IF', { dc: { role: 'supplies', volts: 18 } }));
    expect(found).toMatchObject([
      { code: 'dc-feed-without-load', severity: 'warning', ports: ['injector:IF', 'splitter:IN'], links: ['R2'], values: { volts: 18 } },
      { code: 'value-unknown', severity: 'info', ports: ['splitter:IN'], values: { missing: 'dc' } },
    ]);
  });

  it('counts an unknown loss as zero for the high end and says so', () => {
    const loose = [removeLink('T5'), addLink('T5', 'combiner:OUT', 'amplifier:IN', 'RF', null)];
    const f = only('level-over-limit', check(...loose, setPort('amplifier', 'IN', { damageDbm: 7.5 })));
    expect(f.values.worstDbm).toBeCloseTo(8.0103, 5);
    expect(f.values.lossCountedAsZero).toEqual(['link T5']);
    expect(only('value-unknown', check(...loose))).toMatchObject({ ports: ['amplifier:IN'], links: ['T5'], values: { missing: 'lossDb' } });
  });

  it('says that a limit is missing', () => {
    expect(added(setPort('guide', 'A', { powerRating: null })).map(place)).toEqual(['rating-unknown run:A']);
  });
});

it('finds what a primary unit and its backup share', () => {
  const shared = check().filter((f) => f.code === 'shared-single-point').map((f) => f.units[0]);
  expect(shared).toEqual(['amplifier', 'clock', 'combiner', 'diplexer', 'dish', 'front end', 'injector', 'run', 'splitter']);
  expect(check().find((f) => f.units[0] === 'clock')).toMatchObject({ units: ['clock', 'modem 1', 'modem 2'], links: ['C1', 'C2'], values: { roles: [{ role: 'modem', through: ['10MHz'] }], feeds: ['reference'] } });
});

it('reports frequencies that a unit cuts off', () => {
  expect(check().filter((f) => f.code === 'frequency-range-clipped')).toMatchObject([{ severity: 'info', ports: ['diplexer:RX'], values: { overlapMHz: [12200, 12700] } }]);
});

it('mirrors the frequencies in an inverting converter', () => {
  const plan = (inverting: boolean) => {
    const d = description() as { models: { 'front end': { loMHz: number; inverting: boolean } } };
    Object.assign(d.models['front end'], { loMHz: 13650, inverting });
    return checkStation(readStationPlan(d)).filter((f) => f.severity === 'error').map((f) => f.values.signalMHz);
  };
  expect(plan(true)).toEqual([]);
  expect(plan(false)).toEqual([[-1450, -950]]);
});

it('gives the same findings in the same order for the same plan, and leaves the plan as it is', () => {
  const plan = hilltop();
  const first = checkStation(plan);
  expect(checkStation(plan)).toEqual(first);
  expect(plan).toEqual(hilltop());
  // The order of units and links in the file does not decide the order of the ports that findings are about.
  const turned = { ...plan, units: [...plan.units].reverse(), links: [...plan.links].reverse() };
  expect(checkStation(turned).map((f) => f.units[0])).toEqual(first.map((f) => f.units[0]));
});

it('counts findings by code and port', () => {
  const findings = check(removeLink('T2'), setUnit('converter 1', { gainDb: 25 }));
  const counts = countFindings(at('error', findings));
  expect(counts).toEqual({ 'required-port-open converter 2:IF': 1, 'setting-out-of-range converter 1': 1 });
});
