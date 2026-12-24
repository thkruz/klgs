import { describe, expect, it } from 'vitest';
import { addLink, added, addModel, addUnit, check, checkChanged, coax, errors, gain, guide, hilltop, level, line, lines, notInHealthy, only, removeLink, setPort, setUnit, watt } from './hilltop';
import { checkStation } from '../src/index';

type Loose = Record<string, any>;
/** The errors and warnings of a changed station. */
const changed = (change: (d: Loose) => void) => checkChanged(change).filter((f) => f.severity !== 'info').map(line);
const drop = (d: Loose, ...ids: string[]) => { d.links = d.links.filter((l: { id: string }) => !ids.includes(l.id)); };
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
