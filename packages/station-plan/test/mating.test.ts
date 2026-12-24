import { describe, expect, it } from 'vitest';
import { connectorsMate } from '../src/connectors';
import { checkStation } from '../src/index';
import { check, errors, hilltop, line, lines, notInHealthy, only, checkChanged, patched, removeLink, setPort } from './hilltop';

type Loose = Record<string, any>;
const link = (id: string, values: object) => (d: Loose) => Object.assign(d.links.find((l: { id: string }) => l.id === id), values);
const changed = (change: (d: Loose) => void) => notInHealthy(checkChanged(change)).map(line);

describe('connectors', () => {
  it.each([
    ['SMA', '2.92 mm'], ['SMA', '3.5 mm'], ['WR-75', 'WR75'], ['CPR137G', 'CPR-137G'], ['CPR-137F', 'CPR-137G'],
    ['IEC C13', 'IEC C14'], ['IEC C14 inlet', 'IEC C13'], ['IEC C20', 'IEC C19'], ['IEC C14', 'IEC C15'], ['BS 1363 plug', 'BS 1363 socket'], ['BS 1363 plug, 13 A', 'BS 1363 socket'],
  ])('%s mates with %s', (a, b) => {
    expect(connectorsMate(a, b)).toBe(true);
    expect(connectorsMate(b, a)).toBe(true);
  });

  it.each([
    ['SMA', 'N'], ['WR-75', 'WR-62'], ['WR-137', 'CPR-112G'], ['IEC C14', 'IEC C14'], ['BS 1363 plug', 'BS 1363 plug'], ['BS 1363 socket', 'BS 1363 socket'], ['BS 1363 plug', 'IEC C13'], ['BS 1363 socket', 'IEC C14'], ['IEC C13', 'IEC C13'], ['IEC C20', 'IEC C13'], ['IEC C16', 'IEC C13'], ['IEC C14', 'RJ-45'], ['N', 'WR-75'],
  ])('%s does not mate with %s', (a, b) => {
    expect(connectorsMate(a, b)).toBe(false);
    expect(connectorsMate(b, a)).toBe(false);
  });

  it.each([['WR-137', 'CPR-137G'], ['IEC C99', 'IEC C13'], ['UG-39/U', 'WR-75'], ['Terminal', 'N']])('%s and %s cannot be checked', (a, b) => {
    expect(connectorsMate(a, b)).toBeNull();
    expect(connectorsMate(b, a)).toBeNull();
  });

  it('takes a mains cable without a gender, because the name says it', () => {
    const mains = (from: string, to: string) => changed((d) => {
      d.models.supply.ports[0] = { ...d.models.supply.ports[0], connector: 'IEC C13', gender: null };
      d.models.injector.ports[2] = { ...d.models.injector.ports[2], connector: 'IEC C14', gender: null };
      link('P1', { connectors: { from, to }, genders: {} })(d);
    });
    expect(mains('IEC C14', 'IEC C13')).toEqual([]);
    expect(mains('IEC C14', 'IEC C14')).toEqual(['error connector-mismatch supply:OUT, injector:DC', 'warning cable-not-listed supply:OUT, injector:DC']);
  });
});

describe('links', () => {
  it('compares the genders of two ports that are joined without a cable', () => {
    const direct = (gender: string | null) => changed((d) => {
      link('R2', { cable: 'direct', connectors: {} })(d);
      d.models.splitter.ports[0].gender = gender;
    });
    expect(direct('male')).toEqual([]);
    expect(direct('female')).toEqual(['error gender-mismatch injector:IF, splitter:IN']);
    expect(direct(null)).toEqual(['info value-unknown gender splitter:IN']);
  });

  it('says when it does not know whether two joined ports mate', () => {
    const direct = changed((d) => { link('R2', { cable: 'direct', connectors: {} })(d); Object.assign(d.models.splitter.ports[0], { connector: 'Own type', gender: 'male' }); });
    expect(direct).toEqual(['info value-unknown connectorsMate injector:IF']);
  });

  it('must be for a signal that one of the ports carries', () => {
    for (const signalClass of ['power', 'RF']) {
      const f = only('signal-class-mismatch', checkChanged(link('R2', { signalClass })));
      expect(f).toMatchObject({ severity: 'error', ports: ['injector:IF', 'splitter:IN'], values: { fromClass: 'IF', toClass: 'IF', linkClass: signalClass } });
    }
    expect(changed((d) => { link('R2', { signalClass: 'RF' })(d); d.models.splitter.ports[0].acceptsAlso = ['RF']; })).toEqual([]);
    expect(changed(link('R2', { signalClass: null }))).toEqual([]);
  });

  it('finds a flange on a coax port', () => {
    expect(errors(setPort('amplifier', 'OUT', { signalClass: 'RF', connector: 'N', gender: 'female', impedanceOhm: 50 }))).toEqual(['connector-mismatch amplifier:OUT, run:A', 'signal-class-mismatch amplifier:OUT, run:A']);
    const open = changed((d) => {
      Object.assign(d.models.amplifier.ports[1], { signalClass: 'RF', connector: 'N', gender: 'female', impedanceOhm: 50, acceptsAlso: ['waveguide'] });
      link('W1', { cable: 'coax', connectors: {} })(d);
    });
    expect(open).toEqual(['error connector-mismatch amplifier:OUT, run:A']);
  });

  it('knows the ports that a unit needs beside those of its model', () => {
    const without = (d: Loose) => { d.links = d.links.filter((l: { id: string }) => l.id !== 'R4'); d.open = [{ unit: 'splitter', port: 'OUT 2', declared: true }]; };
    expect(changed(without)).toContain('warning no-path modem 2:RX');
    expect(changed((d) => { without(d); d.units[1].requiredPorts = ['RX']; })).toContain('error required-port-open modem 2:RX');
    expect(changed((d) => { without(d); d.units[1].requiredPorts = ['RX']; }).filter((l) => l.includes('modem 2:RX'))).toHaveLength(1);
  });

  it('says what it needs to know about a link', () => {
    const at = 'injector:IF';
    expect(lines(setPort('injector', 'IF', { signalClass: null }))).toEqual([`info value-unknown signalClass ${at}`]);
    expect(lines(setPort('injector', 'IF', { direction: null }))).toEqual([`info value-unknown direction ${at}`]);
    expect(changed(link('R2', { connectors: { from: null, to: 'SMA' } }))).toEqual([`info value-unknown cableConnector ${at}`]);
    expect(changed((d) => { link('R2', { connectors: { from: 'D-sub-9', to: 'SMA' } })(d); d.models.injector.ports[1].connector = 'D-sub-9'; })).toEqual([`warning cable-not-listed injector:IF, splitter:IN`, `info value-unknown cableGender ${at}`]);
    expect(changed(link('R2', { connectors: { from: 'Own type', to: 'SMA' } }))).toEqual([`info value-unknown connectorsMate ${at}`]);
  });
});

describe('ports without a link', () => {
  it('are listed when the plan does not declare them open', () => {
    const spare = (d: Loose) => {
      d.models.splitter.ports.push({ ...d.models.splitter.ports[2], id: 'OUT 3' });
      d.models.splitter.paths.push({ ...d.models.splitter.paths[1], to: 'OUT 3' });
      d.models.combiner.ports.push({ ...d.models.combiner.ports[2], id: 'MONITOR' });
      d.models.combiner.paths.push({ ...d.models.combiner.paths[0], to: 'MONITOR' });
    };
    expect(changed(spare)).toEqual(['warning port-open combiner:MONITOR', 'info port-open splitter:OUT 3']);
    expect(changed((d) => { spare(d); d.open = [{ unit: 'combiner', port: 'MONITOR', declared: true }, { unit: 'splitter', port: 'OUT 3', declared: false }]; }))
      .toEqual(['info port-open splitter:OUT 3']);
  });

  it('are not a warning when no signal reaches them', () => {
    const quiet = checkChanged((d) => { d.models.combiner.ports.push({ ...d.models.combiner.ports[2], id: 'SPARE' }); });
    expect(notInHealthy(quiet).map(line)).toEqual(['info port-open combiner:SPARE']);
    expect(check(removeLink('T2')).filter((f) => f.code === 'port-open').map(line)).toEqual([]);
  });
});

it('warns about a port that is listed as open and has a link', () => {
  for (const declared of [true, false]) {
    expect(changed((d) => { d.open = [{ unit: 'splitter', port: 'OUT 1', declared }]; })).toEqual(['warning open-port-linked splitter:OUT 1']);
  }
});

describe('a link that the plan requires', () => {
  const required = (from: string, to: string) => {
    const end = (s: string) => { const [unit, port] = s.split(':'); return { unit, port }; };
    return { op: 'addRequiredLink', requiredLink: { from: end(from), to: end(to), reason: 'The converter loses its reference.' } };
  };

  it('can be written in either direction', () => {
    expect(errors(required('clock:3', 'converter 1:REF'), required('converter 1:REF', 'clock:3'))).toEqual([]);
  });

  it('is an error when nothing joins the two ports, also when both have other links', () => {
    expect(only('required-link-missing', check(required('clock:3', 'converter 2:REF'))))
      .toMatchObject({ severity: 'error', ports: ['clock:3', 'converter 2:REF'], units: ['clock', 'converter 2'], values: { reason: 'The converter loses its reference.' } });
  });

  it('stays required when a patch takes the link away', () => {
    const plan = patched(required('clock:3', 'converter 1:REF'));
    plan.links = plan.links.filter((l) => l.id !== 'C3');
    expect(checkStation(plan).filter((f) => f.code === 'required-link-missing')).toHaveLength(1);
    expect(hilltop().requiredLinks).toEqual([]);
  });

  it('names units and ports that exist', () => {
    const wrong = check(required('clock:9', 'converter 9:REF')).filter((f) => f.severity === 'error');
    expect(wrong.map((f) => [f.code, f.values.fields])).toEqual([['unknown-end', ['requiredLinks[0].from']], ['unknown-end', ['requiredLinks[0].to']]]);
  });

  it('has a reason', () => {
    const { requiredLink } = required('clock:3', 'converter 1:REF');
    expect(() => check({ op: 'addRequiredLink', requiredLink: { ...requiredLink, reason: undefined } })).toThrow('requiredLinks[0].reason');
  });
});
