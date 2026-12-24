import { describe, expect, it } from 'vitest';
import { added, check, checkChanged, errors, line, lines, notInHealthy, only, removeLink, setGain, setPort, warnings } from './hilltop';

const dcOf = (unit: string, port: string, role: string | null, volts?: number) => setPort(unit, port, { dc: role && { role, volts } });
/** What every path of the splitter does with DC. */
const splitter = (dc: string | null) => ['OUT 1', 'OUT 2'].map((to) => setGain('splitter', 'IN', to, { dc }));
/** The feed of the LNB also leaks to the splitter, because the injector passes DC. */
const leak = setGain('injector', 'LNB', 'IF', { dc: 'passes' });
/** A feed to the splitter with no part that needs it. */
const onSplitter = dcOf('injector', 'IF', 'supplies', 18);

describe('a supply that is needed', () => {
  it('is missing when the port has no link', () => {
    expect(errors(removeLink('C1'), setPort('modem', 'REF', { required: false }))).toEqual(['reference-missing modem 1:REF']);
    expect(errors(removeLink('P1'), setPort('injector', 'DC', { required: false }), setPort('supply', 'OUT', { required: false })))
      .toEqual(['dc-supply-missing front end:OUT, injector:DC', 'dc-supply-missing injector:DC']);
  });

  it('has one finding when the open port is reported already', () => {
    expect(errors(removeLink('C1'))).toEqual(['required-port-open modem 1:REF']);
  });

  it('does not start in a passive part', () => {
    const found = checkChanged((d) => { d.models.injector.paths.pop(); d.models.injector.ports[2].dc = null; });
    expect(only('dc-supply-missing', found)).toMatchObject({ severity: 'error', ports: ['front end:OUT', 'injector:LNB'] });
  });

  it('does not start in a unit that needs the supply itself, also without a path that says so', () => {
    const found = checkChanged((d) => { d.models.clock.ports.push({ ...d.models.modem.ports[2], id: 'IN', required: false }); });
    expect(found.filter((f) => f.code === 'reference-missing')).toHaveLength(5);
    const dc = checkChanged((d) => { d.models.injector.paths.pop(); d.links = d.links.filter((l: { id: string }) => l.id !== 'P1'); });
    expect(dc.filter((f) => f.code === 'dc-supply-missing').map((f) => f.ports)).toEqual([['front end:OUT', 'injector:DC']]);
  });

  it('cannot be checked when an input for the reference has no role', () => {
    const found = checkChanged((d) => { d.models.clock.ports.push({ ...d.models.modem.ports[2], id: 'IN', required: false, ref10MHz: null }); });
    expect(found.filter((f) => f.code === 'reference-missing')).toEqual([]);
    expect(found.find((f) => f.values.missing === 'ref10MHz')).toMatchObject({ severity: 'info', ports: ['clock:IN'] });
  });

  it('cannot be checked when the role of the other end is not known', () => {
    expect(lines(dcOf('injector', 'LNB', null))).toEqual(['info value-unknown dc injector:LNB']);
    expect(lines(setPort('clock', '1', { ref10MHz: null }))).toEqual(['info value-unknown ref10MHz clock:1']);
  });

  it('has a voltage that is too high, too low or right', () => {
    expect(errors(dcOf('injector', 'LNB', 'supplies', 24.1))).toEqual(['dc-voltage-mismatch front end:OUT, injector:LNB']);
    expect(errors(dcOf('injector', 'LNB', 'supplies', 24))).toEqual([]);
    expect(errors(dcOf('injector', 'LNB', 'supplies', 14.9))).toEqual(['dc-voltage-mismatch front end:OUT, injector:LNB']);
  });

  it('takes the voltage from the origin when the feeding port has none', () => {
    const open = dcOf('injector', 'LNB', 'supplies');
    expect(added(open)).toEqual([]);
    expect(errors(open, dcOf('supply', 'OUT', 'supplies', 13))).toEqual(['dc-voltage-mismatch front end:OUT, supply:OUT']);
  });
});

describe('DC on a signal line', () => {
  it('goes through parts that pass it, to a port that must not get it', () => {
    const f = only('dc-into-port', check(leak));
    expect(f).toMatchObject({ severity: 'error', ports: ['splitter:IN', 'injector:LNB'], values: { volts: 18, role: 'forbidden' } });
    expect(errors(leak, dcOf('splitter', 'IN', null), ...splitter('passes'), ...['OUT 1', 'OUT 2'].map((p) => dcOf('splitter', p, null))))
      .toEqual(['dc-into-port modem 1:RX, injector:LNB', 'dc-into-port modem 2:RX, injector:LNB']);
  });

  it('stops at a part that blocks it', () => {
    expect(added(leak, dcOf('splitter', 'IN', 'blocks'), ...splitter('blocks'))).toEqual([]);
  });

  it('does not go from one input of a switch to the other', () => {
    const position = (p: string | null) => [setGain('combiner', 'IN 1', 'OUT', { dc: 'passes', position: p && '1' }), setGain('combiner', 'IN 2', 'OUT', { dc: 'passes', position: p && '2' })];
    const feed = (p: string | null) => errors(...position(p), dcOf('amplifier', 'IN', 'blocks'), dcOf('combiner', 'IN 1', 'supplies', 18), dcOf('combiner', 'IN 2', null), dcOf('combiner', 'OUT', null));
    expect(feed('by position')).toEqual(['dc-into-port converter 1:RF, combiner:IN 1']);
    expect(feed(null)).toEqual(['dc-into-port converter 1:RF, combiner:IN 1', 'dc-into-port converter 2:RF, combiner:IN 1']);
  });

  it('cannot be checked past a path that does not say what it does', () => {
    const open = [leak, dcOf('splitter', 'IN', null)];
    expect(lines(...open, ...splitter(null))).toEqual(['info value-unknown paths.dc splitter:IN']);
    // A blocking path does not say whether the port takes the voltage.
    expect(lines(...open, ...splitter('blocks'))).toEqual(['info value-unknown dc splitter:IN']);
  });

  it('feeds an LNB through parts that pass it, against the direction of the signal', () => {
    const feed = (dc: string | null) => notInHealthy(checkChanged((d) => {
      d.models.injector.ports.pop(); d.models.injector.paths.pop();
      d.units = d.units.filter((u: { id: string }) => u.id !== 'supply'); d.links = d.links.filter((l: { id: string }) => l.id !== 'P1');
      for (const m of [d.models.injector, d.models.splitter]) { for (const p of m.ports) p.dc = null; for (const p of m.paths) p.dc = 'passes'; }
      d.models.splitter.paths[1].dc = dc;
      d.models.receiver = structuredClone(d.models.modem);
      d.models.receiver.ports[1].dc = { role: 'supplies', volts: 18 };
      d.models.modem.ports[1].dc = { role: 'blocks' };
      d.units[0].model = 'receiver';
    }));
    expect(feed('passes')).toEqual([]);
    expect(feed(null).map(line)).toEqual(['info value-unknown paths.dc splitter:IN']);
  });

  it('is wrong when two supplies feed each other', () => {
    expect(errors(dcOf('front end', 'OUT', 'supplies', 18))).toEqual(['dc-into-port injector:LNB, front end:OUT']);
  });

  it('is not there when the feed is off', () => {
    expect(errors(dcOf('front end', 'OUT', 'forbidden'))).toEqual(['dc-into-port front end:OUT, injector:LNB']);
    expect(added(dcOf('front end', 'OUT', 'forbidden'), dcOf('injector', 'LNB', 'blocks'))).toEqual([]);
  });
});

describe('dc-feed-without-load', () => {
  it('is a warning for a feed that nothing on its line needs', () => {
    const f = only('dc-feed-without-load', check(onSplitter, dcOf('splitter', 'IN', 'blocks')));
    expect(f).toMatchObject({ severity: 'warning', ports: ['injector:IF', 'splitter:IN'], units: ['injector', 'splitter'], links: ['R2'], values: { volts: 18 } });
  });

  it('is given beside the value that is not known', () => {
    expect(lines(onSplitter, dcOf('splitter', 'IN', null))).toEqual(['warning dc-feed-without-load injector:IF, splitter:IN', 'info value-unknown dc splitter:IN']);
    expect(lines(onSplitter, dcOf('splitter', 'IN', null), ...splitter(null)))
      .toEqual(['warning dc-feed-without-load injector:IF, splitter:IN', 'info value-unknown paths.dc splitter:IN']);
  });

  it('is not given when a port needs the feed, also behind a part that passes it', () => {
    expect(warnings()).toEqual([]);
    const needs = dcOf('modem', 'RX', 'needs');
    const pass = [onSplitter, dcOf('splitter', 'IN', null), dcOf('splitter', 'OUT 1', null), dcOf('splitter', 'OUT 2', null), ...splitter('passes')];
    expect(warnings(...pass, needs)).toEqual([]);
    expect(warnings(...pass, dcOf('modem', 'RX', 'blocks'))).toHaveLength(1);
  });

  it('is not given beside the error for a port that must not get DC', () => {
    expect(lines(onSplitter)).toEqual(['error dc-into-port splitter:IN, injector:IF']);
  });
});
