import { describe, expect, it } from 'vitest';
import { addLink, added, addModel, addUnit, check, checkChanged, coax, errors, gain, guide, hilltop, level, line, lines, notInHealthy, only, removeLink, setGain, setPort, setUnit, watt } from './hilltop';
import { applyPatch, checkStation, FORMAT } from '../src/index';

type Loose = Record<string, any>;
/** The errors and warnings of a changed station. */
const changed = (change: (d: Loose) => void) => checkChanged(change).filter((f) => f.severity !== 'info').map(line);
const drop = (d: Loose, ...ids: string[]) => {
  d.links = d.links.filter((l: { id: string }) => !ids.includes(l.id));
  for (const f of d.feeds) f.links = f.links.filter((id: string) => !ids.includes(id));
};
const open = (d: Loose, ...ports: string[]) => { d.open = ports.map((p) => { const [unit, port] = p.split(':'); return { unit, port, declared: true }; }); };

describe('modems', () => {
  it('are judged for each direction', () => {
    const onlyReceives = (d: Loose) => { drop(d, 'T2', 'T4', 'C4'); d.units = d.units.filter((u: { id: string }) => u.id !== 'converter 2'); open(d, 'combiner:IN 2', 'clock:4'); };
    expect(changed(onlyReceives)).toEqual(['warning no-path modem 2:TX']);
    expect(changed((d) => { onlyReceives(d); d.open.push({ unit: 'modem 2', port: 'TX', declared: true }); })).toEqual([]);
    expect(changed((d) => { onlyReceives(d); d.units[1].settings = { role: 'spare' }; })).not.toContain('warning no-path modem 2:TX');
  });

  it('are an error without any signal link', () => {
    const found = checkChanged((d) => { drop(d, 'T2', 'R4'); d.models.mixer.ports[0].required = false; });
    expect(only('no-path', found.filter((f) => f.units.includes('modem 2')))).toMatchObject({ severity: 'error', ports: ['modem 2:TX', 'modem 2:RX'] });
  });

  it('can have a second output for a monitor, but not a second dead transmitter', () => {
    const run = (kind: string) => changed((d) => {
      d.models.modem.ports.push({ ...d.models.modem.ports[0], id: 'MON' });
      d.models.meter = { kind, ports: [coax('IN', 'in', 'IF', [950, 1450], { levelDbm: level(-60, 10), damageDbm: 20, damageBasis: 'stated', powerRating: watt(1) })] };
      d.units.push({ id: 'meter', model: 'meter' });
      d.links.push(addLink('M1', 'modem 1:MON', 'meter:IN', 'IF').link);
    });
    expect(run('spectrum-analyzer')).toEqual([]);
    expect(run('load')).toEqual([]);
    expect(run('splitter')).toEqual(['error no-path modem 1:MON']);
  });

  it('have to be there for the chain checks', () => {
    const found = checkChanged((d) => { d.models.modem.kind = 'receiver'; });
    expect(found.find((f) => f.values.missing === 'modem')).toMatchObject({ code: 'value-unknown', severity: 'info' });
  });
});

describe('inputs of active units', () => {
  it('need a signal, whatever the kind of the unit', () => {
    // Two converters without a modem: each input is linked to a pad that nothing feeds.
    const pad = [addModel('pad', { kind: 'pad', ports: [coax('A', 'in', 'IF', [950, 1450], { powerRating: watt(1) }), coax('B', 'out', 'IF', [950, 1450])], paths: [gain('A', 'B', -3, -3)] }), addUnit('pad', 'pad')];
    expect(errors(...pad, removeLink('T2'), addLink('T2', 'pad:B', 'converter 2:IF', 'IF'))).toEqual(['no-path converter 2:IF']);
    // Only the first input after the break is reported, not those of the units after it.
    expect(errors(removeLink('T1'), removeLink('T2'), ...pad, removeLink('T3'), setPort('mixer', 'IF', { required: false }), addLink('T2', 'pad:B', 'converter 2:IF', 'IF')).filter((e) => !e.includes('modem')))
      .toEqual(['no-path converter 2:IF']);
  });
});

it('has one finding for a supply line on a signal input', () => {
  const found = errors(removeLink('T2'), setPort('injector', 'LNB', { direction: 'bidirectional' }), addLink('T2', 'injector:LNB', 'converter 2:IF', 'IF'), setPort('injector', 'LNB', { multipleLinks: true }));
  expect(found.filter((e) => e.includes('converter 2:IF'))).toEqual(['dc-into-port converter 2:IF, injector:LNB']);
});

describe('kinds of units', () => {
  it('that the check does not know are a warning, because the name can hide an amplifier', () => {
    const found = checkChanged((d) => { d.models.amplifier.kind = 'power-amplifier'; });
    expect(found.find((f) => f.values.missing === 'kind')).toMatchObject({ code: 'value-unknown', severity: 'warning', units: ['amplifier'], values: { kind: 'power-amplifier' } });
    const without = checkChanged((d) => { d.models.amplifier.kind = null; });
    expect(without.find((f) => f.values.missing === 'kind')).toMatchObject({ severity: 'info', units: ['amplifier'] });
  });
});

describe('a test loop', () => {
  /** A loop that takes its signal from a coupler after the amplifier and puts it before the LNB. */
  const UP = [14000, 14500], DOWN = [12200, 12700];
  const coupler = (range: number[], couplingDb: number, input: boolean) => ({ kind: 'coupler', ports: [
    guide('A', 'in', range, { powerRating: watt(300) }), guide('B', 'out', range), coax('TEST', input ? 'in' : 'out', 'RF', range, { ...(input && { powerRating: watt(1) }) }),
  ], paths: [gain('A', 'B', -0.1, -0.1), gain(...(input ? ['TEST', 'B'] : ['A', 'TEST']) as [string, string], couplingDb, couplingDb)] });
  const loop = (extra: Loose = {}, inputs = ['IN'], offsetMHz: number | null = 1800) => [
    addModel('take', coupler(UP, -50, false)), addModel('give', coupler(DOWN, -40, true)),
    addModel('loop', { kind: 'translator', offsetMHz, ports: [
      ...inputs.map((id) => coax(id, 'in', 'RF', UP, { levelDbm: level(-60, 10), damageDbm: 15, damageBasis: 'stated' })), coax('OUT', 'out', 'RF', DOWN),
    ], paths: inputs.map((id) => gain(id, 'OUT', -50, -40)) }),
    addUnit('take', 'take'), addUnit('give', 'give'), addUnit('loop', 'loop', extra),
    removeLink('W1'), addLink('W1', 'amplifier:OUT', 'take:A', 'waveguide', 0), addLink('W1b', 'take:B', 'run:A', 'waveguide', 0),
    removeLink('W4'), addLink('W4', 'diplexer:RX', 'give:A', 'waveguide', 0), addLink('W4b', 'give:B', 'front end:IN', 'waveguide', 0),
    addLink('L1', 'take:TEST', 'loop:IN', 'RF'), addLink('L2', 'loop:OUT', 'give:TEST', 'RF'),
  ];

  it('behind the amplifier is a warning, because it is dead while the amplifier is off', () => {
    const f = only('chain-order', check(...loop()));
    expect(f).toMatchObject({ severity: 'warning', ports: ['take:TEST', 'loop:IN'], links: ['L1'], values: { worksOnlyWithAmplifier: ['amplifier'] } });
    expect(errors(...loop())).toEqual([]);
  });

  it('is an error when it has to work with the amplifier off', () => {
    expect(errors(...loop({ mustWorkWithAmplifierOff: true }))).toEqual(['chain-order take:TEST, loop:IN']);
    expect(errors(...loop({ mustWorkWithAmplifierOff: false }))).toEqual([]);
  });

  it('is not said to depend on the amplifier when another input is fed before it', () => {
    const split = addModel('split', { kind: 'splitter', ports: [coax('IN', 'in', 'RF', UP, { powerRating: watt(1) }), coax('1', 'out', 'RF', UP), coax('2', 'out', 'RF', UP)], paths: [gain('IN', '1', -4, -3), gain('IN', '2', -4, -3)] });
    const f = only('chain-order', check(...loop({}, ['IN', 'IN 2']), split, addUnit('split', 'split'), removeLink('T5'),
      addLink('T5', 'combiner:OUT', 'split:IN', 'RF'), addLink('T6', 'split:1', 'amplifier:IN', 'RF'), addLink('L3', 'split:2', 'loop:IN 2', 'RF')));
    expect(f).toMatchObject({ severity: 'warning', ports: ['take:TEST', 'loop:IN'], values: { alsoFedBeforeAmplifier: ['loop:IN 2'] } });
    expect(f.values).not.toHaveProperty('worksOnlyWithAmplifier');
  });

  it('lowers the frequency by its offset', () => {
    // 14000 to 14500 MHz less 1800 is 12200 to 12700.
    expect(only('frequency-range-mismatch', check(...loop({}, ['IN'], -1800)))).toMatchObject({ severity: 'error', ports: ['loop:OUT'], values: { signalMHz: [15800, 16300] } });
    expect(lines(...loop({}, ['IN'], null)).filter((l) => l.includes('unknown'))).toEqual(['info value-unknown offsetMHz loop:OUT']);
  });
});

it('leaves a station without signals alone', () => {
  const found = checkStation({ ...hilltop(), units: [], links: [], redundancy: [], feeds: [] });
  expect(found).toEqual([]);
  expect(added(setUnit('modem 1', { role: 'main' }), setPort('modem', 'TX', { notes: 'free text' }))).toEqual([]);
});

describe('feeds and redundancy', () => {
  it('name units and links that exist', () => {
    const wrong = checkChanged((d) => { Object.assign(d.feeds[0], { source: 'clok', consumers: ['modem 9'], links: ['C1', 'C9'] }); });
    expect(wrong.filter((f) => f.code === 'unknown-end').map((f) => [f.severity, f.values.name]).sort()).toEqual([['error', 'C9'], ['error', 'clok'], ['error', 'modem 9']]);
  });

  it('agree with the links of the plan', () => {
    const feed = (values: object) => checkChanged((d) => { Object.assign(d.feeds[0], values); }).filter((f) => f.severity === 'error');
    expect(feed({ consumers: ['modem 1', 'modem 2', 'converter 1', 'converter 2'] })).toEqual([]);
    expect(feed({ consumers: ['modem 1', 'combiner'] })).toMatchObject([{ code: 'feed-mismatch', units: ['clock', 'combiner'], values: { feed: 'reference', wrong: 'consumers' } }]);
    expect(feed({ links: ['C1', 'C2', 'C3', 'C4', 'R2'] })).toMatchObject([{ code: 'feed-mismatch', links: ['R2'], values: { wrong: 'links' } }]);
    // A consumer is on the feed, but the supply does not come from it.
    for (const consumers of [['modem 1'], ['modem 1', 'modem 2', 'converter 1', 'converter 2']]) {
      expect(feed({ source: 'modem 1', consumers })).toContainEqual(expect.objectContaining({ code: 'feed-mismatch', values: { feed: 'reference', wrong: 'links' } }));
    }
    expect(feed({ source: 'supply', links: ['C1'] })).toMatchObject([{ code: 'feed-mismatch', links: ['C1'] }]);
  });

  it('do not repeat a missing cable, and a patch can replace a cable', () => {
    const plan = hilltop();
    plan.feeds[0]!.consumers = ['modem 1'];
    const run = (...patch: object[]) => checkStation(applyPatch(plan, { format: FORMAT, kind: 'patch', patch })).filter((f) => f.severity === 'error').map(line);
    expect(run(removeLink('C1'))).toEqual(['error required-port-open modem 1:REF']);
    expect(checkChanged((d) => { d.feeds[0].consumers = ['modem 1']; drop(d, 'C1'); }).filter((f) => f.severity === 'error').map(line)).toEqual(['error required-port-open modem 1:REF']);
    expect(run(removeLink('C1'), addLink('C9', 'clock:1', 'modem 1:REF', '10MHz'))).toEqual([]);
    // The new cable comes from a second clock, which the feed does not know.
    expect(run(removeLink('C1'), addUnit('clock 2', 'clock'), addLink('C9', 'clock 2:1', 'modem 1:REF', '10MHz'))).toEqual([]);
    expect(run(removeLink('C1'), addLink('C1', 'clock:1', 'modem 1:REF', '10MHz'))).toEqual([]);
  });

  it('need two units for a pair', () => {
    const pair = checkChanged((d) => { d.redundancy[0].backup = 'modem 1'; });
    expect(only('backup-is-primary', pair)).toMatchObject({ severity: 'error', units: ['modem 1'], values: { role: 'modem' } });
  });
});

it('takes a spare on a test load as a warning', () => {
  const onLoad = (role: string) => checkChanged((d) => {
    d.models.stop = { kind: 'load', ports: [coax('IN', 'in', 'IF', [900, 2100], { powerRating: watt(1) })], paths: [] };
    d.units.push({ id: 'stop', model: 'stop' });
    d.units.find((u: { id: string }) => u.id === 'modem 2').settings = { role };
    d.links.find((l: { id: string }) => l.id === 'T2').to = { unit: 'stop', port: 'IN' };
  }).filter((f) => f.code === 'no-path' && f.ports.includes('modem 2:TX')).map((f) => f.severity);
  expect(onLoad('main')).toEqual(['error']);
  expect(onLoad('spare')).toEqual(['warning']);
});

describe('the position of a switch', () => {
  /** A switch after the amplifier, to the antenna or to a load. */
  const station = (position?: string) => notInHealthy(checkChanged((d) => {
    drop(d, 'W1');
    const up = [14000, 14500], rated = { powerRating: watt(300) };
    d.models.changeover = { kind: 'switch', ports: [guide('IN', 'in', up, rated), guide('ANTENNA', 'out', up), guide('LOAD', 'out', up)],
      paths: [gain('IN', 'ANTENNA', 0, 0, { position: 'antenna' }), gain('IN', 'LOAD', 0, 0, { position: 'load' })] };
    d.models.load = { kind: 'load', ports: [guide('IN', 'in', up, rated)] };
    d.units.push({ id: 'changeover', model: 'changeover', settings: position ? { position } : {} }, { id: 'load', model: 'load' });
    d.links.push(addLink('S1', 'amplifier:OUT', 'changeover:IN', 'waveguide', 0).link, addLink('S2', 'changeover:ANTENNA', 'run:A', 'waveguide', 0).link, addLink('S3', 'changeover:LOAD', 'load:IN', 'waveguide', 0).link);
  })).filter((f) => f.code !== 'shared-single-point');

  it('is information when it cuts a transmitter off', () => {
    expect(station()).toEqual([]);
    expect(station('antenna')).toEqual([]);
    expect(station('load')).toMatchObject([{ code: 'switch-cuts-off', severity: 'info', units: ['changeover', 'modem 1', 'modem 2'], ports: ['modem 1:TX', 'modem 2:TX'], values: { positions: { changeover: 'load' } } }]);
  });

  it('is information when it cuts a receiver or one input off', () => {
    const inputs = [setGain('combiner', 'IN 1', 'OUT', { position: '1' }), setGain('combiner', 'IN 2', 'OUT', { position: '2' }), setUnit('combiner', { position: '1' })];
    expect(added(...inputs).filter((f) => f.code === 'switch-cuts-off')).toMatchObject([{ units: ['combiner', 'modem 2'], ports: ['modem 2:TX'] }]);
    const outputs = [setGain('splitter', 'IN', 'OUT 1', { position: '1' }), setGain('splitter', 'IN', 'OUT 2', { position: '2' }), setUnit('splitter', { position: '2' })];
    expect(added(...outputs).filter((f) => f.code === 'switch-cuts-off')).toMatchObject([{ units: ['splitter', 'modem 1'], ports: ['modem 1:RX'] }]);
  });
});

describe('a signal over fiber', () => {
  const fiber = (id: string, direction: string) => ({ id, direction, signalClass: 'fiber', connector: 'SC/APC', gender: 'female', dc: { role: 'forbidden' } });
  /** The transmit line of modem 1 goes over a fiber. `more` changes the station after that. */
  const over = (more: (d: Loose) => void = () => {}) => notInHealthy(checkChanged((d) => {
    drop(d, 'T1');
    d.models['to fiber'] = { kind: 'fiber-converter', ports: [coax('IN', 'in', 'IF', [950, 1450], { levelDbm: level(-40, 0), damageDbm: 10, damageBasis: 'stated' }), fiber('LIGHT', 'out')], paths: [{ from: 'IN', to: 'LIGHT', dc: 'blocks' }] };
    d.models['from fiber'] = { kind: 'fiber-converter', ports: [fiber('LIGHT', 'in'), coax('OUT', 'out', 'IF', [950, 1450], { levelDbm: level(-22, -12) })], paths: [{ from: 'LIGHT', to: 'OUT', dc: 'blocks' }] };
    d.units.push({ id: 'sender', model: 'to fiber' }, { id: 'receiver', model: 'from fiber' });
    d.links.push(addLink('F1', 'modem 1:TX', 'sender:IN', 'IF').link, addLink('F3', 'receiver:OUT', 'converter 1:IF', 'IF').link,
      { ...addLink('F2', 'sender:LIGHT', 'receiver:LIGHT', 'fiber', null, 'SC/APC').link, cable: 'fiber', genders: { from: 'male', to: 'male' } });
    more(d);
  }));

  it('goes on when the units state the path', () => {
    expect(over().map(line)).toEqual([]);
    expect(over((d) => { d.models['from fiber'].paths = []; }).map(line)).toContain('error no-path modem 1:TX');
  });

  it('keeps its frequency and takes its level from the output after the fiber', () => {
    const f = over((d) => { d.units[0].settings.frequencyMHz = [1000, 1036]; d.models.mixer.ports[0].frequencyMHz = [1100, 1450]; });
    expect(f.filter((x) => x.severity === 'error').map(line)).toEqual(['error frequency-range-mismatch converter 1:IF']);
    expect(only('level-over-limit', over((d) => { d.models['from fiber'].ports[1].levelDbm = level(-22, 20); }))).toMatchObject({ severity: 'error', ports: ['converter 1:IF'], values: { worstDbm: 19 } });
    expect(over((d) => { d.models['from fiber'].ports[1].levelDbm = null; }).map(line)).toContain('info value-unknown levelDbm.max receiver:OUT');
  });

  it('is not there on a network fiber', () => {
    const network = notInHealthy(checkChanged((d) => {
      d.models.router = { kind: 'network-switch', ports: [fiber('A', 'bidirectional'), fiber('B', 'bidirectional')] };
      d.units.push({ id: 'router 1', model: 'router' }, { id: 'router 2', model: 'router' });
      d.links.push({ ...addLink('N1', 'router 1:A', 'router 2:A', 'fiber', null, 'SC/APC').link, cable: 'fiber', genders: { from: 'male', to: 'male' } });
    }));
    expect(network.map(line)).toEqual(['info port-open router 1:B', 'info port-open router 2:B']);
  });
});
