import { describe, expect, it } from 'vitest';
import { checkStation, FORMAT, readStationPlan, StationPlanError, type StationFinding } from '../src/index';
import { connectorsMate, isGenderless } from '../src/connectors';

/** An invented amateur radio station: a transceiver, an SWR meter and a coupler into a dummy load, a receiver behind pads and DC power. */
type Fields = Record<string, any>;
const level = (min: number | null, max: number | null) => ({ min, max, nominal: null, basis: 'stated' });
const watt = (w: number) => ({ watts: w, kind: 'cw', basis: 'stated' });
const BAND = [144, 148];
const rf = (id: string, direction: string, connector: string, more: Fields = {}) =>
  ({ id, direction, connector, gender: 'female', signalClass: 'RF', frequencyMHz: BAND, impedanceOhm: 50, dc: { role: 'forbidden' }, ...more });
const through = (from: string, to: string, db: number) => ({ from, to, gainDb: { min: db, max: db }, dc: 'blocks', basis: { gainDb: 'stated' } });
const dcPort = (id: string, direction: string, dc: Fields, more: Fields = {}) => ({ id, direction, signalClass: 'power', connector: 'power pole', dc, ...more });
const needs = (amps: number) => ({ role: 'needs', minV: 12, maxV: 15, amps });
const audio = (id: string, direction: string, gender: string) => ({ id, direction, gender, signalClass: 'audio', connector: 'audio 3.5 mm' });
const plug = (from: string, to: string, more: Fields = {}) => ({ from, to, ...more });

function bench(): Fields {
  const models: Record<string, Fields> = {
    transceiver: { kind: 'transceiver', ports: [
      rf('ANT', 'bidirectional', 'UHF', { levelDbm: level(-120, -10), transmitDbm: level(37, 47), damageDbm: 10, damageBasis: 'stated' }),
      dcPort('DC', 'in', needs(10)), audio('PHONES', 'out', 'female'),
    ] },
    meter: { kind: 'swr-meter', ports: [
      rf('TX', 'bidirectional', 'N', { powerRating: watt(200), levelDbm: level(30, null) }), rf('ANT', 'bidirectional', 'N', { powerRating: watt(200) }),
    ], paths: [through('TX', 'ANT', -0.2), through('ANT', 'TX', -0.2)] },
    coupler: { kind: 'coupler', ports: [
      rf('IN', 'bidirectional', 'N', { powerRating: watt(200) }), rf('OUT', 'bidirectional', 'N', { powerRating: watt(200) }),
      rf('COUPLED', 'out', 'SMA', { powerRating: watt(2) }),
    ], paths: [through('IN', 'OUT', -0.3), through('OUT', 'IN', -0.3), through('IN', 'COUPLED', -30)] },
    load: { kind: 'load', ports: [rf('IN', 'in', 'N', { powerRating: watt(200) })] },
    pad: { kind: 'pad', ports: [rf('IN', 'in', 'SMA', { powerRating: watt(2) }), rf('OUT', 'out', 'SMA')], paths: [through('IN', 'OUT', -20)] },
    receiver: { kind: 'receiver', ports: [
      rf('IN', 'in', 'SMA', { levelDbm: level(-110, 0), damageDbm: 10, damageBasis: 'stated' }), dcPort('DC', 'in', needs(1)),
    ] },
    supply: { kind: 'dc-supply', ports: [dcPort('OUT', 'out', { role: 'supplies', volts: 13.8, amps: 30 })] },
    fuse: { kind: 'fuse', ports: [
      dcPort('IN', 'in', { role: 'needs', minV: 0, maxV: 60 }), dcPort('OUT', 'out', { role: 'supplies' }, { multipleLinks: true }),
    ], paths: [{ from: 'IN', to: 'OUT', carries: ['dc'], fuseA: 15 }] },
    headset: { kind: null, ports: [audio('PLUG', 'in', 'male')] },
  };
  const units = ['transceiver', 'meter', 'coupler', 'load', 'pad', 'receiver', 'supply', 'fuse', 'headset'].map((id) => ({ id, model: id }));
  const coax = (id: string, a: [string, string], b: [string, string], ends: [string, string]) =>
    ({ id, from: { unit: a[0], port: a[1] }, to: { unit: b[0], port: b[1] }, lossDb: 0.1, lossBasis: 'stated', connectors: plug(...ends) });
  const lead = (id: string, a: [string, string], b: [string, string]) =>
    ({ id, from: { unit: a[0], port: a[1] }, to: { unit: b[0], port: b[1] }, connectors: plug('power pole', 'power pole') });
  const links: Fields[] = [
    coax('radio', ['transceiver', 'ANT'], ['meter', 'TX'], ['UHF', 'N']),
    coax('sense', ['meter', 'ANT'], ['coupler', 'IN'], ['N', 'N']),
    coax('dummy', ['coupler', 'OUT'], ['load', 'IN'], ['N', 'N']),
    coax('tap', ['coupler', 'COUPLED'], ['pad', 'IN'], ['SMA', 'SMA']),
    coax('listen', ['pad', 'OUT'], ['receiver', 'IN'], ['SMA', 'SMA']),
    lead('mains side', ['supply', 'OUT'], ['fuse', 'IN']),
    lead('radio power', ['fuse', 'OUT'], ['transceiver', 'DC']),
    lead('receiver power', ['fuse', 'OUT'], ['receiver', 'DC']),
    { id: 'headset', from: { unit: 'transceiver', port: 'PHONES' }, to: { unit: 'headset', port: 'PLUG' }, cable: 'direct' },
  ];
  return { format: FORMAT, station: 'bench', models, units, links };
}

const check = (change: (p: Fields) => void = () => {}): StationFinding[] => {
  const plan = bench();
  change(plan);
  return checkStation(readStationPlan(plan));
};
const port = (p: Fields, model: string, id: string): Fields => p.models[model].ports.find((x: Fields) => x.id === id);
const link = (p: Fields, id: string): Fields => p.links.find((l: Fields) => l.id === id);
const place = (f: StationFinding) => `${f.code} ${f.ports.join(', ')}`;
const errors = (all: StationFinding[]) => all.filter((f) => f.severity === 'error').map(place);
const of = (all: StationFinding[], code: string) => all.filter((f) => f.code === code);
const only = (all: StationFinding[], code: string) => { expect(of(all, code)).toHaveLength(1); return of(all, code)[0]!; };
/** Puts an analyzer where the dummy load is. */
const analyzer = (more: Fields = {}) => (p: Fields) => {
  p.models.load = { kind: 'antenna-analyzer', ports: [rf('IN', 'bidirectional', 'N', more)] };
};
const antenna = (p: Fields) => {
  p.models.load = { kind: 'antenna-feed', ports: [rf('IN', 'bidirectional', 'N', { levelDbm: level(-100, -60), powerRating: watt(500) })] };
};

describe('the correct bench', () => {
  it('has no error and no warning', () => {
    expect(check().filter((f) => f.severity !== 'info')).toEqual([]);
  });

  it('receives from an antenna into the same port, and the meter does not read what is received', () => {
    const found = check((p) => { antenna(p); port(p, 'meter', 'ANT').levelDbm = level(30, null); });
    expect(found.filter((f) => f.severity !== 'info')).toEqual([]);
    expect(of(found, 'value-unknown')).toEqual([]);
  });

  it('asks for no modem', () => {
    expect(of(check(), 'value-unknown').map((f) => f.values.missing)).not.toContain('modem');
  });
});

describe('transmit power', () => {
  it('destroys a receiver that is joined directly', () => {
    const found = check((p) => { link(p, 'listen').from = { unit: 'coupler', port: 'COUPLED' }; p.links.splice(p.links.indexOf(link(p, 'tap')), 1); });
    expect(errors(found)).toEqual(['level-over-limit receiver:IN']);
    expect(only(found, 'level-over-limit').values).toMatchObject({ limit: 'levelDbm.max', limitDbm: 0 });
  });

  it.each([['pad', 'IN'], ['load', 'IN'], ['meter', 'ANT'], ['coupler', 'IN']])('is compared with the rating of %s:%s', (unit, id) => {
    const found = check((p) => { port(p, unit, id).powerRating = watt(0.001); });
    expect(errors(found)).toEqual([`level-over-limit ${unit}:${id}`]);
  });

  it('is compared with the rating of a cable adapter', () => {
    const found = check((p) => {
      p.models.adapter = { kind: 'pad', ports: [rf('A', 'bidirectional', 'N', { powerRating: watt(10) }), rf('B', 'bidirectional', 'N')], paths: [through('A', 'B', 0), through('B', 'A', 0)] };
      p.units.push({ id: 'adapter', model: 'adapter' });
      link(p, 'dummy').to = { unit: 'adapter', port: 'A' };
      p.links.push({ id: 'short', from: { unit: 'adapter', port: 'B' }, to: { unit: 'load', port: 'IN' }, lossDb: 0, connectors: plug('N', 'N') });
    });
    expect(errors(found)).toEqual(['level-over-limit adapter:A']);
  });

  it('asks for the transmit level when it is not stated, and still knows that the port sends', () => {
    const found = check((p) => { delete port(p, 'transceiver', 'ANT').transmitDbm; });
    expect(of(found, 'value-unknown').map((f) => `${f.values.missing} ${f.ports}`)).toContain('transmitDbm.max transceiver:ANT');
    expect(errors(check((p) => { delete port(p, 'transceiver', 'ANT').transmitDbm; analyzer()(p); }))).toEqual(['power-into-analyzer load:IN']);
  });

  it.each(['in', 'out', undefined])('is sent whatever direction the antenna port states: %s', (direction) => {
    const found = check((p) => { port(p, 'transceiver', 'ANT').direction = direction; port(p, 'load', 'IN').powerRating = watt(1); });
    expect(errors(found)).toContain('level-over-limit load:IN');
  });

  it('follows a link that is written toward the transceiver from a port without a direction', () => {
    const found = check((p) => {
      delete port(p, 'meter', 'TX').direction;
      const l = link(p, 'radio');
      [l.from, l.to, l.connectors] = [l.to, l.from, plug('N', 'UHF')];
      port(p, 'load', 'IN').powerRating = watt(1);
    });
    expect(errors(found)).toContain('level-over-limit load:IN');
  });

  it('into an output, where the trace ends, is reported', () => {
    const found = check((p) => { port(p, 'coupler', 'OUT').direction = 'out'; port(p, 'coupler', 'IN').direction = 'in'; });
    expect(errors(found)).toEqual([]);
    const reversed = check((p) => { link(p, 'radio').to = { unit: 'pad', port: 'OUT' }; link(p, 'radio').connectors.to = 'SMA'; p.links.splice(p.links.indexOf(link(p, 'listen')), 1); });
    expect(errors(reversed)).toContain('output-to-output transceiver:ANT, pad:OUT');
    const deeper = check((p) => { link(p, 'sense').to = { unit: 'pad', port: 'OUT' }; link(p, 'sense').connectors.to = 'SMA'; });
    expect(errors(deeper)).toContain('output-to-output meter:ANT, pad:OUT');
  });
});

describe('antenna analyzer', () => {
  it.each([{}, { damageDbm: 60, damageBasis: 'stated' }])('must not get transmit power: %o', (more) => {
    const found = check(analyzer(more));
    expect(errors(found)).toEqual(['power-into-analyzer load:IN']);
    expect(only(found, 'power-into-analyzer').values).toEqual({ from: ['transceiver'] });
  });

  it('is also reached when its port is stated as an output', () => {
    expect(errors(check((p) => { analyzer()(p); port(p, 'load', 'IN').direction = 'out'; }))).toEqual(['power-into-analyzer load:IN']);
  });

  it('must not get the output of an amplifier', () => {
    const found = check((p) => {
      analyzer()(p);
      p.models.amplifier = { kind: 'high-power-amplifier', ports: [rf('OUT', 'out', 'N', { levelDbm: level(30, 40) })] };
      p.units.push({ id: 'amplifier', model: 'amplifier' });
      link(p, 'dummy').from = { unit: 'amplifier', port: 'OUT' };
    });
    expect(errors(found)).toEqual(['power-into-analyzer load:IN']);
    expect(only(found, 'power-into-analyzer').values).toEqual({ from: ['amplifier'] });
  });
});

describe('SWR meter', () => {
  it('warns below its reading range', () => {
    const found = check((p) => { port(p, 'meter', 'TX').levelDbm = level(40, null); });
    const f = only(found, 'level-below-need');
    expect([f.severity, place(f)]).toEqual(['warning', 'level-below-need meter:TX']);
    expect(errors(found)).toEqual([]);
  });

  it('only warns when no setting reaches the range', () => {
    expect(only(check((p) => { port(p, 'meter', 'TX').levelDbm = level(50, null); }), 'level-below-need').severity).toBe('warning');
  });
});

describe('time-limited rating', () => {
  const limited = (watts: number, seconds?: number) => (p: Fields) => { port(p, 'load', 'IN').powerRating = { watts, seconds, kind: 'time-limited', basis: 'stated' }; };

  it('is an error when the power is over it', () => {
    const found = check(limited(10, 60));
    expect(errors(found)).toEqual(['level-over-limit load:IN']);
    expect(of(found, 'rating-time-limited')).toEqual([]);
  });

  it('names the seconds when the power is within it', () => {
    const found = check(limited(100, 60));
    const f = only(found, 'rating-time-limited');
    expect([f.severity, place(f), f.values.seconds]).toEqual(['warning', 'rating-time-limited load:IN', 60]);
    expect(errors(found)).toEqual([]);
  });

  it('asks for the seconds when they are not stated', () => {
    expect(only(check(limited(100)), 'rating-unknown').values.missing).toBe('powerRating.seconds');
  });

  it('says nothing about what an antenna receives', () => {
    const found = check((p) => { antenna(p); port(p, 'transceiver', 'ANT').powerRating = { watts: 200, seconds: 60, kind: 'time-limited', basis: 'stated' }; });
    expect(of(found, 'rating-time-limited')).toEqual([]);
  });
});

describe('DC current', () => {
  const fuse = (amps?: number) => (p: Fields) => { p.models.fuse.paths[0].fuseA = amps; };
  const supply = (amps?: number) => (p: Fields) => { port(p, 'supply', 'OUT').dc.amps = amps; };
  const over = 'dc-over-current';

  it('adds the consumers behind a fuse', () => {
    const f = only(check(fuse(10.5)), over);
    expect([f.severity, place(f), f.values]).toEqual(['error', `${over} fuse:OUT, transceiver:DC, receiver:DC`, { limit: 'fuse', limitA: 10.5, totalA: 11 }]);
    expect(of(check(fuse(11)), over)).toEqual([]);
  });

  it('adds the consumers of a supply, also behind a fuse', () => {
    const f = only(check(supply(8)), over);
    expect([place(f), f.values]).toEqual([`${over} supply:OUT, transceiver:DC, receiver:DC`, { limit: 'supply', limitA: 8, totalA: 11 }]);
  });

  it('counts a limit on a supply port that is itself fed', () => {
    expect(only(check((p) => { port(p, 'fuse', 'OUT').dc.amps = 9; }), over).ports[0]).toBe('fuse:OUT');
  });

  it('counts a consumer in full against each of two supplies', () => {
    const found = check((p) => {
      p.models.second = { kind: 'battery', ports: [dcPort('OUT', 'out', { role: 'supplies', volts: 13.8, amps: 5 })] };
      p.units.push({ id: 'battery', model: 'second' });
      port(p, 'fuse', 'IN').multipleLinks = true;
      supply(5)(p);
      p.links.push({ id: 'battery', from: { unit: 'battery', port: 'OUT' }, to: { unit: 'fuse', port: 'IN' }, connectors: plug('power pole', 'power pole') });
    });
    expect(of(found, over).map((f) => f.ports[0])).toEqual(['battery:OUT', 'supply:OUT']);
  });

  it.each([fuse(15), supply(30)])('asks what a consumer takes where a limit is stated', (only1) => {
    const found = check((p) => { fuse()(p); supply()(p); only1(p); delete port(p, 'receiver', 'DC').dc.amps; });
    expect(of(found, 'value-unknown').filter((f) => f.values.missing === 'dc.amps').map((f) => f.ports)).toEqual([['receiver:DC']]);
  });

  it('is silent without a stated limit', () => {
    const found = check((p) => { fuse()(p); supply()(p); delete port(p, 'receiver', 'DC').dc.amps; port(p, 'transceiver', 'DC').dc.amps = 999; });
    expect(of(found, over)).toEqual([]);
    expect(of(found, 'value-unknown').map((f) => f.values.missing)).not.toContain('dc.amps');
  });
});

describe('connections', () => {
  it('a UHF port does not take an N plug', () => {
    expect(errors(check((p) => { link(p, 'radio').connectors.from = 'N'; }))).toEqual(['connector-mismatch transceiver:ANT, meter:TX']);
  });

  it('an audio plug does not go into an RF socket size', () => {
    expect(errors(check((p) => { port(p, 'headset', 'PLUG').connector = '3.5 mm'; }))).toEqual(['connector-mismatch transceiver:PHONES, headset:PLUG']);
  });

  it('audio is a class of its own, unless a port also takes it', () => {
    const serial = (more: Fields) => (p: Fields) => { Object.assign(port(p, 'headset', 'PLUG'), { signalClass: 'control', ...more }); };
    expect(errors(check(serial({})))).toEqual(['signal-class-mismatch transceiver:PHONES, headset:PLUG']);
    expect(errors(check(serial({ acceptsAlso: ['audio'] })))).toEqual([]);
  });

  it('power pole has no gender to report', () => {
    const found = check((p) => { link(p, 'radio power').genders = plug('male', 'male'); });
    expect(found.filter((f) => f.code === 'gender-mismatch' || /ender/.test(String(f.values.missing)))).toEqual([]);
    const direct = check((p) => { Object.assign(link(p, 'radio power'), { cable: 'direct', connectors: undefined }); });
    expect(direct.filter((f) => /ender/.test(String(f.values.missing)))).toEqual([]);
  });

  it.each(['banana', 'audio 3.5 mm', 'barrel 5.5x2.1'])('takes a %s cable end for a plug', (name) => {
    const found = check((p) => {
      port(p, 'headset', 'PLUG').connector = name;
      port(p, 'transceiver', 'PHONES').connector = name;
      port(p, 'headset', 'PLUG').gender = 'female';
      Object.assign(link(p, 'headset'), { cable: null, connectors: plug(name, name) });
    });
    expect(of(found, 'gender-mismatch')).toEqual([]);
    expect(found.filter((f) => f.values.missing === 'cableGender')).toEqual([]);
  });

  it.each([
    ['power pole', 'power pole', true], ['power pole', 'banana', false], ['banana', 'banana', true], ['banana', 'binding post', true], ['binding post', 'banana', true],
    ['barrel 5.5x2.1', 'barrel 5.5x2.1', true], ['barrel 5.5x2.1', 'barrel 5.5x2.5', false], ['barrel', 'barrel 5.5x2.1', null], ['barrel', 'barrel 5.5x2.5', null],
    ['audio 3.5 mm', 'audio 3.5 mm', true], ['audio 3.5 mm', '3.5 mm', false], ['audio 3.5 mm', 'SMA', false], ['audio 2.5 mm', '2.92 mm', false],
    ['audio 6.35 mm', 'SMA', false], ['audio 2.5 mm', 'audio 3.5 mm', false],
    ['RP-SMA', 'RP-SMA', true], ['RP-SMA', 'SMA', false], ['RP-SMA', '3.5 mm', false], ['RP-SMA', '2.92 mm', false],
    ['UHF', 'UHF', true], ['UHF', 'N', false], ['UHF', 'BNC', false], ['UHF', 'SMA', false],
  ])('%s with %s: %s', (a, b, mate) => {
    expect(connectorsMate(a, b)).toBe(mate);
    expect(connectorsMate(b, a)).toBe(mate);
  });
});

describe('kinds', () => {
  it.each(['swr-meter', 'duplexer', 'fuse', 'antenna-analyzer', 'dc-supply', 'battery', 'transceiver'])('%s is known', (kind) => {
    const found = check((p) => { p.models.load.kind = kind; });
    expect(found.filter((f) => f.values.missing === 'kind' && f.units.includes('load'))).toEqual([]);
  });

  it('a supply does not start in a fuse', () => {
    expect(errors(check((p) => { p.models.fuse.paths = []; port(p, 'fuse', 'IN').dc = { role: 'blocks' }; }))).toContain('dc-supply-missing fuse:OUT, receiver:DC, transceiver:DC');
  });
});

describe('reader', () => {
  const refused = (change: (p: Fields) => void) => expect(() => check(change)).toThrow(StationPlanError);

  it('refuses new fields where no check would read them', () => {
    refused((p) => { port(p, 'load', 'IN').transmitDbm = level(0, 1); });
    refused((p) => { port(p, 'load', 'IN').powerRating = { watts: 1, kind: 'cw', seconds: 5, basis: 'stated' }; });
    refused((p) => { p.models.pad.paths[0].fuseA = 1; });
  });

  it('refuses values that cannot be', () => {
    refused((p) => { p.models.fuse.paths[0].fuseA = 0; });
    refused((p) => { port(p, 'supply', 'OUT').dc.amps = -1; });
    refused((p) => { port(p, 'load', 'IN').powerRating = { watts: 1, kind: 'time-limited', seconds: 0, basis: 'stated' }; });
  });
});

/** An amplifier behind the transceiver, with a way back for reception. */
const amplifier = (back: Fields = {}, gain = 10) => (p: Fields) => {
  p.models.booster = { kind: 'high-power-amplifier', ports: [
    rf('IN', 'bidirectional', 'N', { levelDbm: level(30, 50) }), rf('OUT', 'bidirectional', 'N', { levelDbm: level(40, 60) }),
  ], paths: [through('IN', 'OUT', gain), { ...through('OUT', 'IN', -0.5), ...back }] };
  p.units.push({ id: 'booster', model: 'booster' });
  link(p, 'sense').to = { unit: 'booster', port: 'IN' };
  p.links.push({ id: 'boosted', from: { unit: 'booster', port: 'OUT' }, to: { unit: 'coupler', port: 'IN' }, lossDb: 0, connectors: plug('N', 'N') });
};
const reversed = (l: Fields) => { [l.from, l.to] = [l.to, l.from]; if (l.connectors) [l.connectors.from, l.connectors.to] = [l.connectors.to, l.connectors.from]; };
/** A part of two ports, A and B, between the transceiver and the meter. */
const between = (paths: Fields[], direction: string | null = 'bidirectional', kind = 'pad') => (p: Fields) => {
  p.models.q = { kind, ports: ['A', 'B'].map((id) => ({ ...rf(id, 'bidirectional', 'N'), direction })), paths };
  p.units.push({ id: 'q', model: 'q' });
  link(p, 'sense').to = { unit: 'q', port: 'A' };
  p.links.push({ id: 'on', from: { unit: 'q', port: 'B' }, to: { unit: 'coupler', port: 'IN' }, lossDb: 0, connectors: plug('N', 'N') });
};

describe('a transmitter with a path at its antenna port', () => {
  it.each([['ANT', 'PHONES'], ['PHONES', 'ANT']])('still sends with a path from %s to %s', (from, to) => {
    const found = check((p) => { p.models.transceiver.paths = [{ from, to, dc: 'blocks' }]; port(p, 'load', 'IN').powerRating = watt(1); });
    expect(errors(found)).toContain('level-over-limit load:IN');
  });
});

describe('a way back through an amplifier', () => {
  it('gives no power of its own at the radio', () => {
    expect(errors(check(amplifier()))).not.toContain('level-over-limit transceiver:ANT');
  });

  it.each([{ saturationDbm: 50 }, { ratedOutputDbm: 50 }, { p1dbDbm: 50 }, { gainDb: { min: 0, max: 3 } }])('is an amplifier when it states %o', (back) => {
    expect(errors(check(amplifier(back)))).toContain('level-over-limit transceiver:ANT');
  });

  it('has no trip of its own', () => {
    const found = check((p) => { amplifier()(p); antenna(p); p.units.find((u: Fields) => u.id === 'booster').settings = { tripDbm: 70 }; });
    expect(of(found, 'value-unknown').map((f) => `${f.values.missing} ${f.ports}`)).not.toContain('transmitDbm.min booster:IN');
    expect(of(found, 'trip-below-limit')).toEqual([]);
  });

  it('leaves the received signal out of the level of the amplifier output', () => {
    const found = check((p) => { amplifier()(p); antenna(p); });
    expect(of(found, 'level-below-need').flatMap((f) => f.ports)).not.toContain('booster:OUT');
  });
});

describe('transmit power at an end', () => {
  const stuck = (p: Fields) => between([through('B', 'A', 0)])(p);
  it.each([false, true])('is reported at a passive part without a path on, reversed: %s', (swap) => {
    const found = check((p) => { stuck(p); if (swap) reversed(link(p, 'sense')); });
    expect(of(found, 'no-path').map(place)).toContain('no-path q:A');
  });

  it('is right at a load and at an antenna', () => {
    expect(of(check(), 'no-path')).toEqual([]);
    expect(of(check(antenna), 'no-path')).toEqual([]);
  });
});

describe('a port without a direction', () => {
  it.each([false, true])('is reached whichever end of the link is written first, reversed: %s', (swap) => {
    const found = check((p) => {
      between([through('A', 'B', 0), through('B', 'A', 0)], null)(p);
      port(p, 'load', 'IN').powerRating = watt(1);
      if (swap) for (const id of ['sense', 'on']) reversed(link(p, id));
    });
    expect(errors(found)).toContain('level-over-limit load:IN');
  });

  it('on the way into an output is reported', () => {
    const found = check((p) => { between([through('A', 'B', 0)], null)(p); port(p, 'coupler', 'IN').direction = 'out'; });
    expect(errors(found)).toContain('output-to-output q:B, coupler:IN');
  });
});

describe('rings', () => {
  it.each([false, true])('lose no sender on the way to an analyzer, reversed: %s', (swap) => {
    const found = check((p) => {
      const ports = (...ids: string[]) => ids.map((id) => rf(id, 'bidirectional', 'N'));
      const both = (a: string, b: string) => [through(a, b, 0), through(b, a, 0)];
      p.models.sw = { kind: 'switch', ports: ports('A', 'B', 'COM'), paths: [...both('A', 'COM'), ...both('B', 'COM')] };
      p.models.tee = { kind: 'splitter', ports: ports('A', 'B', 'C'), paths: [...both('A', 'B'), ...both('A', 'C'), ...both('B', 'C')] };
      p.models.meter2 = { kind: 'antenna-analyzer', ports: ports('P') };
      p.units = ['transceiver', 'sw', 'tee', 'meter2'].map((id) => ({ id, model: id }));
      p.links = [['transceiver:ANT', 'sw:A'], ['sw:COM', 'tee:A'], ['tee:C', 'sw:B'], ['tee:B', 'meter2:P']].map((ends, i) => {
        const [from, to] = ends.map((e) => ({ unit: e.split(':')[0], port: e.split(':')[1] }));
        const l = { id: `r${i}`, from, to, lossDb: 0 };
        if (swap) reversed(l);
        return l;
      });
    });
    expect(of(found, 'power-into-analyzer').map((f) => [place(f), f.values.from])).toEqual([['power-into-analyzer meter2:P', ['transceiver']]]);
  });
});

describe('DC with two ways', () => {
  /** The receiver is fed by the fuse of 15 A and by a second fuse. */
  const second = (amps: number, swap: boolean) => (p: Fields) => {
    p.models.small = { kind: 'fuse', ports: p.models.fuse.ports, paths: [{ from: 'IN', to: 'OUT', carries: ['dc'], fuseA: amps }] };
    p.units.push({ id: 'small', model: 'small' });
    port(p, 'supply', 'OUT').multipleLinks = true;
    port(p, 'receiver', 'DC').multipleLinks = true;
    const more = [
      { id: 'small in', from: { unit: 'supply', port: 'OUT' }, to: { unit: 'small', port: 'IN' }, connectors: plug('power pole', 'power pole') },
      { id: 'small out', from: { unit: 'small', port: 'OUT' }, to: { unit: 'receiver', port: 'DC' }, connectors: plug('power pole', 'power pole') },
    ];
      if (swap) p.links.unshift(...more); else p.links.push(...more);
  };

  it('only warns for two supplies, because either may carry the current', () => {
    const found = check((p) => {
      p.models.second = { kind: 'battery', ports: [dcPort('OUT', 'out', { role: 'supplies', volts: 13.8, amps: 5 })] };
      p.units.push({ id: 'battery', model: 'second' });
      port(p, 'fuse', 'IN').multipleLinks = true;
      port(p, 'supply', 'OUT').dc.amps = 5;
      p.links.push({ id: 'battery', from: { unit: 'battery', port: 'OUT' }, to: { unit: 'fuse', port: 'IN' }, connectors: plug('power pole', 'power pole') });
    });
    expect(of(found, 'dc-over-current').map((f) => f.severity)).toEqual(['warning', 'warning']);
  });

  it.each([false, true])('only warns for a fuse that the other way avoids, first: %s', (swap) => {
    const found = of(check(second(0.5, swap)), 'dc-over-current');
    expect(found.map((f) => [f.severity, f.ports[0]])).toEqual([['warning', 'small:OUT']]);
  });

  it('is an error for a limit that is on every way', () => {
    const found = check((p) => { second(15, false)(p); port(p, 'supply', 'OUT').dc.amps = 8; });
    expect(of(found, 'dc-over-current').map((f) => [f.severity, f.ports[0]])).toEqual([['error', 'supply:OUT']]);
  });

  it.each([false, true])('reads a second way to one origin as live, first: %s', (swap) => {
    const found = check((p) => {
      p.models.converter = { kind: 'other', ports: [dcPort('IN', 'in', needs(1)), dcPort('OUT', 'out', { role: 'supplies', volts: 24 })] };
      p.units.push({ id: 'converter', model: 'converter' });
      port(p, 'fuse', 'OUT').multipleLinks = true;
      port(p, 'receiver', 'DC').multipleLinks = true;
      const more = [
        { id: 'to converter', from: { unit: 'fuse', port: 'OUT' }, to: { unit: 'converter', port: 'IN' }, connectors: plug('power pole', 'power pole') },
        { id: 'from converter', from: { unit: 'converter', port: 'OUT' }, to: { unit: 'receiver', port: 'DC' }, connectors: plug('power pole', 'power pole') },
      ];
      if (swap) p.links.unshift(...more); else p.links.push(...more);
    });
    expect(of(found, 'dc-voltage-mismatch').map(place)).toEqual(['dc-voltage-mismatch receiver:DC, converter:OUT']);
    expect(of(found, 'dc-supply-missing')).toEqual([]);
  });
});

describe('a battery on float', () => {
  it('is written as a consumer of the charging current', () => {
    const found = check((p) => {
      p.models.battery = { kind: 'battery', ports: [dcPort('OUT', 'in', needs(2))] };
      p.units.push({ id: 'battery', model: 'battery' });
      port(p, 'fuse', 'OUT').multipleLinks = true;
      p.links.push({ id: 'float', from: { unit: 'fuse', port: 'OUT' }, to: { unit: 'battery', port: 'OUT' }, connectors: plug('power pole', 'power pole') });
    });
    expect(errors(found)).toEqual([]);
    expect(of(found, 'dc-over-current')).toEqual([]);
  });
});

describe('analyzer port and posts', () => {
  it('asks no signal for an analyzer port stated as an input', () => {
    const found = check((p) => { analyzer()(p); port(p, 'load', 'IN').direction = 'in'; port(p, 'coupler', 'OUT').direction = 'bidirectional'; });
    expect(of(found, 'no-path')).toEqual([]);
  });

  it('two binding posts do not mate', () => {
    expect([connectorsMate('binding post', 'binding post'), connectorsMate('barrel', 'barrel')]).toEqual([false, true]);
  });
});

const missing = (found: StationFinding[]) => of(found, 'value-unknown').map((f) => `${f.values.missing} ${f.ports}`);
/** Takes the transceiver off the air. */
const silent = (p: Fields) => { p.links.splice(p.links.indexOf(link(p, 'radio')), 1); };
/** A second part of one port, linked to a port of the bench. */
const extra = (p: Fields, id: string, kind: string, more: Fields, to: [string, string], ends: [string, string] = ['N', 'N']) => {
  p.models[id] = { kind, ports: [rf('P', 'bidirectional', 'N', more)] };
  p.units.push({ id, model: id });
  p.links.push({ id, from: { unit: id, port: 'P' }, to: { unit: to[0], port: to[1] }, lossDb: 0, connectors: plug(...ends) });
};
/** The dummy load gives way to what is named. */
const instead = (id: string, kind: string, more: Fields) => (p: Fields) => {
  p.links.splice(p.links.indexOf(link(p, 'dummy')), 1);
  extra(p, id, kind, more, ['coupler', 'OUT']);
};

describe('the antenna port', () => {
  it('is one with a transmit level and no signal class', () => {
    const found = check((p) => { delete port(p, 'transceiver', 'ANT').signalClass; port(p, 'load', 'IN').powerRating = watt(1); });
    expect(errors(found)).toContain('level-over-limit load:IN');
  });

  it('sends without a stated transmit level also with a path', () => {
    const found = check((p) => {
      analyzer()(p);
      delete port(p, 'transceiver', 'ANT').transmitDbm;
      p.models.transceiver.paths = [{ from: 'PHONES', to: 'ANT', dc: 'blocks' }];
    });
    expect(errors(found)).toContain('power-into-analyzer load:IN');
  });
});

describe('what arrives at a meter', () => {
  const needs30 = (p: Fields) => { port(p, 'meter', 'ANT').levelDbm = level(30, null); };
  const low = (found: StationFinding[]) => of(found, 'level-below-need').flatMap((f) => f.ports);

  it('needs the lowest level of the transmitter', () => {
    const found = check((p) => { port(p, 'meter', 'TX').levelDbm = level(30, null); port(p, 'transceiver', 'ANT').transmitDbm = level(null, 47); });
    expect(missing(found)).toContain('transmitDbm.min transceiver:ANT');
  });

  it('asks the meter for what it cannot know', () => {
    const found = check((p) => { port(p, 'meter', 'TX').levelDbm = level(30, null); port(p, 'transceiver', 'ANT').transmitDbm = level(null, 47); });
    expect(of(found, 'value-unknown').find((f) => f.values.missing === 'transmitDbm.min')!.values.neededAt).toContain('meter:TX');
  });

  it('is judged when transmitted and received power meet', () => {
    const found = check((p) => {
      antenna(p);
      port(p, 'meter', 'TX').levelDbm = level(30, null);
      p.models.mix = { kind: 'combiner', ports: ['1', '2', 'OUT'].map((id) => rf(id, 'bidirectional', 'N')), paths: [through('1', 'OUT', 0), through('2', 'OUT', 0)] };
      p.units.push({ id: 'mix', model: 'mix' });
      link(p, 'radio').to = { unit: 'mix', port: '1' };
      p.links.push({ id: 'mixed', from: { unit: 'mix', port: 'OUT' }, to: { unit: 'meter', port: 'TX' }, lossDb: 0, connectors: plug('N', 'N') });
      extra(p, 'whip', 'antenna', { levelDbm: level(-100, -60) }, ['mix', '2']);
    });
    expect(low(found)).toContain('meter:TX');
  });

  it('is left out when an antenna of its own kind receives it', () => {
    expect(low(check((p) => { silent(p); needs30(p); instead('whip', 'antenna', { levelDbm: level(-100, -60) })(p); }))).not.toContain('meter:ANT');
  });

  it('is judged when a source that is no antenna gives it', () => {
    expect(low(check((p) => { silent(p); needs30(p); instead('generator', 'reference', { levelDbm: level(-100, -60) })(p); }))).toContain('meter:ANT');
  });

  it('is judged after a receiving amplifier', () => {
    const found = check((p) => {
      silent(p);
      amplifier({ gainDb: { min: 20, max: 20 } })(p);
      antenna(p);
      port(p, 'meter', 'ANT').levelDbm = level(30, null);
    });
    expect(low(found)).toContain('meter:ANT');
    expect(low(found)).toContain('booster:OUT');
  });
});

describe('a return path', () => {
  it('adds no signal when nothing comes into the output', () => {
    const found = check((p) => { amplifier()(p); delete port(p, 'transceiver', 'ANT').levelDbm.min; });
    expect(missing(found)).not.toContain('levelDbm.min transceiver:ANT');
  });

  it('leaves a received level out only at the output', () => {
    const found = check((p) => {
      silent(p);
      amplifier()(p);
      link(p, 'boosted').to = { unit: 'load', port: 'IN' };
      p.links.splice(p.links.indexOf(link(p, 'dummy')), 1);
      p.links.splice(p.links.indexOf(link(p, 'boosted')), 1);
      extra(p, 'generator', 'reference', { levelDbm: level(-100, -60) }, ['booster', 'OUT']);
    });
    expect(of(found, 'level-below-need').flatMap((f) => f.ports)).toContain('booster:OUT');
  });

  it('can have no gain', () => {
    expect(errors(check(amplifier({ gainDb: { min: 0, max: 0 } })))).not.toContain('level-over-limit transceiver:ANT');
  });

  it('can leave its gain unsaid', () => {
    const found = check((p) => { silent(p); amplifier({ gainDb: null })(p); antenna(p); port(p, 'meter', 'ANT').damageDbm = 40; });
    expect(errors(found)).not.toContain('level-over-limit meter:ANT');
  });

  it('gives nothing when nothing comes into the output', () => {
    const found = check((p) => { amplifier()(p); link(p, 'sense').to = { unit: 'pad', port: 'OUT' }; link(p, 'sense').connectors.to = 'SMA'; });
    expect(of(found, 'port-open').filter((f) => f.ports[0] === 'booster:IN').map((f) => f.severity)).toEqual(['info']);
  });

  it('is no output for the trip', () => {
    const found = check((p) => { silent(p); amplifier()(p); antenna(p); p.units.find((u: Fields) => u.id === 'booster').settings = { tripDbm: -200 }; });
    expect(of(found, 'trip-below-limit')).toEqual([]);
  });

  it('adds no amplifier to what reaches an analyzer', () => {
    const found = check((p) => {
      amplifier()(p);
      p.models.meter = { kind: 'antenna-analyzer', ports: [rf('TX', 'bidirectional', 'N'), rf('ANT', 'bidirectional', 'N')] };
      link(p, 'radio').to = { unit: 'booster', port: 'OUT' };
      link(p, 'boosted').from = { unit: 'meter', port: 'ANT' };
      link(p, 'sense').from = { unit: 'booster', port: 'IN' };
      link(p, 'sense').to = { unit: 'meter', port: 'TX' };
    });
    expect(of(found, 'power-into-analyzer').find((f) => f.ports[0] === 'meter:TX')!.values.from).toEqual(['transceiver']);
  });
});

describe('ends and analyzers', () => {
  it('an antenna port stated as an input still feeds the receiver', () => {
    const found = check((p) => { port(p, 'transceiver', 'ANT').direction = 'in'; });
    expect(of(found, 'no-path').flatMap((f) => f.ports)).not.toContain('receiver:IN');
  });

  it('a part without any path is no end, unless it is a load or a feed', () => {
    const found = check(between([]));
    expect(of(found, 'no-path').map(place)).toContain('no-path q:A');
  });

  it('asks no signal for an input of an analyzer that nothing reaches', () => {
    const found = check((p) => {
      p.links.splice(p.links.indexOf(link(p, 'listen')), 1);
      extra(p, 'test', 'antenna-analyzer', {}, ['pad', 'OUT'], ['N', 'SMA']);
      p.models.test.ports[0].direction = 'in';
      silent(p);
    });
    expect(of(found, 'no-path').flatMap((f) => f.ports)).not.toContain('test:P');
  });

  it('does not take an analyzer for a sender', () => {
    const found = check((p) => {
      p.links.splice(p.links.indexOf(link(p, 'listen')), 1);
      extra(p, 'test', 'antenna-analyzer', {}, ['receiver', 'IN'], ['N', 'SMA']);
    });
    expect(of(found, 'no-path').flatMap((f) => f.ports)).toContain('receiver:IN');
  });
});

describe('small rules', () => {
  it('a fuse counts only on the way through it', () => {
    const found = check((p) => {
      p.models.fuse.ports.push(dcPort('IN 2', 'in', { role: 'needs', minV: 0, maxV: 60 }));
      p.models.fuse.paths.push({ from: 'IN 2', to: 'OUT', carries: ['dc'], fuseA: 1 });
    });
    expect(of(found, 'dc-over-current')).toEqual([]);
  });

  it('a sum of currents that equals the limit passes', () => {
    const found = check((p) => { port(p, 'transceiver', 'DC').dc.amps = 0.1; port(p, 'receiver', 'DC').dc.amps = 0.2; p.models.fuse.paths[0].fuseA = 0.3; });
    expect(of(found, 'dc-over-current')).toEqual([]);
  });

  it('a supply that is not fed counts no current', () => {
    const found = check((p) => {
      p.models.fuse.ports[1].dc.amps = 1;
      p.links.splice(p.links.indexOf(link(p, 'mains side')), 1);
    });
    expect(of(found, 'dc-over-current')).toEqual([]);
  });

  it('a power pole with spaces around its name has no gender', () => {
    expect(isGenderless(' power pole ')).toBe(true);
    const found = check((p) => { delete port(p, 'supply', 'OUT').gender; port(p, 'supply', 'OUT').connector = ' power pole '; });
    expect(found.filter((f) => f.code.startsWith('gender') && f.links.includes('mains side'))).toEqual([]);
    expect(missing(found).filter((m) => m.includes('gender'))).toEqual([]);
  });
});
