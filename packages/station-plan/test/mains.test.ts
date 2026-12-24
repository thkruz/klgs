import { describe, expect, it } from 'vitest';
import { checkStation, FORMAT, readStationPlan, StationPlanError, type StationFinding } from '../src/index';

/** A wall outlet, a power strip and a radio with a supply input. */
type Fields = Record<string, any>;

const inlet = (id: string, more: Fields = {}) => ({ id, direction: 'in', signalClass: 'power', connector: 'IEC C14', mains: { role: 'needs', minV: 200, maxV: 240, ...more } });
const outlet = (id: string, more: Fields = {}) => ({ id, direction: 'out', signalClass: 'power', connector: 'IEC C13', mains: { role: 'supplies', ...more } });
const lead = (id: string, from: [string, string], to: [string, string]) =>
  ({ id, from: { unit: from[0], port: from[1] }, to: { unit: to[0], port: to[1] }, connectors: { from: 'IEC C14', to: 'IEC C13' }, genders: {} });

function plan(volts: number | null, more: Fields = {}): Fields {
  const models: Record<string, Fields> = {
    wall: { kind: null, ports: [outlet('OUT', { volts })] },
    strip: { kind: null, ports: [inlet('IN', { minV: 90, maxV: 250 }), outlet('OUT')] },
    radio: { kind: null, ports: [inlet('AC', more)] },
  };
  return {
    format: FORMAT, station: 'mains', models,
    units: Object.keys(models).map((id) => ({ id, model: id })),
    links: [lead('feed', ['wall', 'OUT'], ['strip', 'IN']), lead('radio power', ['strip', 'OUT'], ['radio', 'AC'])],
  };
}
const check = (p: Fields): StationFinding[] => checkStation(readStationPlan(p));
const mains = (p: Fields) => check(p)
  .filter((f) => f.code === 'mains-voltage-mismatch' || String(f.values.missing).startsWith('mains.'))
  .map((f) => `${f.severity} ${f.code} ${f.ports.join()} ${f.values.missing ?? f.values.volts}`);

describe('mains voltage', () => {
  it('passes a voltage inside the range, also through a power strip', () => {
    expect(mains(plan(230))).toEqual([]);
    expect(check(plan(230)).filter((f) => f.severity === 'error')).toEqual([]);
  });

  it('is an error outside the range, against the outlet that states the voltage', () => {
    expect(mains(plan(120))).toEqual(['error mains-voltage-mismatch radio:AC,wall:OUT 120']);
  });

  it('reports a voltage or a range that is not known, and no error', () => {
    expect(mains(plan(null))).toEqual(['info value-unknown wall:OUT mains.volts']);
    expect(mains(plan(120, { minV: null, maxV: null }))).toEqual(['info value-unknown radio:AC mains.maxV', 'info value-unknown radio:AC mains.minV']);
  });

  it('reports a voltage that is not known when strips feed only each other', () => {
    const p = plan(230);
    p.links[0].from = { unit: 'strip', port: 'OUT' };
    expect(mains(p)).toContain('info value-unknown strip:OUT mains.volts');
  });

  it('keeps the kind of a stated power, and refuses one without a power', () => {
    const port = (o: Fields) => Object.values(readStationPlan(plan(230, o)).models).flatMap((m) => m.ports).find((p) => p.mains?.role === 'needs' && p.mains.wattsKind);
    expect(port({ watts: 40, wattsKind: 'maximum' })?.mains).toMatchObject({ watts: 40, wattsKind: 'maximum' });
    expect(() => readStationPlan(plan(230, { wattsKind: 'typical' }))).toThrow('wattsKind');
    expect(() => readStationPlan(plan(230, { watts: 40, wattsKind: 'rating' }))).toThrow('wattsKind');
  });

  it('refuses a role that it does not know', () => {
    expect(() => readStationPlan(plan(230, { role: 'passes' }))).toThrow(StationPlanError);
  });
});

/** A UPS that feeds a radio directly and two more units through a strip. */
function upsPlan(ratingW: number | null, meterW: number | null, secondSource = false): Fields {
  const rating = ratingW === null ? {} : { powerRating: { watts: ratingW, kind: 'cw', basis: 'stated' } };
  const load = (id: string, watts: number | null) => inlet(id, { watts });
  const models: Record<string, Fields> = {
    wall: { kind: null, ports: [outlet('OUT', { volts: 230 }), outlet('OUT 2', { volts: 230 })] },
    ups: { kind: 'ups', ports: [{ ...inlet('IN'), ...rating }, outlet('1', { volts: 230 }), outlet('2', { volts: 230 })] },
    strip: { kind: null, ports: [inlet('IN'), outlet('1'), outlet('2')] },
    radio: { kind: null, ports: [load('AC 1', 300), load('AC 2', 300)] },
    computer: { kind: null, ports: [load('AC', 200)] },
    meter: { kind: null, ports: [load('AC', meterW)] },
  };
  return {
    format: FORMAT, station: 'ups', models,
    units: Object.keys(models).map((id) => ({ id, model: id })),
    links: [
      lead('ups feed', ['wall', 'OUT'], ['ups', 'IN']), lead('radio', ['ups', '1'], ['radio', 'AC 1']),
      lead('strip', ['ups', '2'], ['strip', 'IN']), lead('computer', ['strip', '1'], ['computer', 'AC']), lead('meter', ['strip', '2'], ['meter', 'AC']),
      ...(secondSource ? [lead('radio 2', ['wall', 'OUT 2'], ['radio', 'AC 2'])] : []),
    ],
  };
}
const ups = (p: Fields) => check(p)
  .filter((f) => f.code === 'ups-over-load' || f.values.missing === 'mains.watts' || f.values.missing === 'powerRating')
  .map((f) => [f.severity, f.code, f.ports[0], f.values.missing ?? f.values.loadW].join(' '));

describe('UPS load', () => {
  it('passes a load at the rating, through a strip too', () => {
    expect(ups(upsPlan(600, 100))).toEqual([]);
    expect(check(upsPlan(600, 100)).filter((f) => f.severity !== 'info')).toEqual([]);
  });

  it('is an error over the rating', () => {
    expect(ups(upsPlan(599, 100))).toEqual(['error ups-over-load ups:IN 600']);
  });

  it('counts a unit with two inputs on the same UPS once, and for certain', () => {
    const p = upsPlan(599, 100);
    p.models.ups.ports.push(outlet('3', { volts: 230 }));
    p.links.push(lead('radio 2', ['ups', '3'], ['radio', 'AC 2']));
    expect(ups(p)).toEqual(['error ups-over-load ups:IN 600']);
  });

  it('is a warning when the load is over only with a unit that has a second source', () => {
    expect(ups(upsPlan(500, 100, true))).toEqual(['warning ups-over-load ups:IN 600']);
  });

  it('does not count what an input takes from another source', () => {
    const p = upsPlan(600, 100, true);
    p.models.radio.ports[1].mains.watts = 2000;
    expect(ups(p)).toEqual([]);
    p.links.pop();
    expect(ups(p)).toEqual([]);
  });

  it('is checked at an outlet that states a rating', () => {
    const p = upsPlan(1000, 100);
    p.models.ups.ports[2].powerRating = { watts: 250, kind: 'cw', basis: 'stated' };
    expect(ups(p)).toEqual(['error ups-over-load ups:2 300']);
  });

  it('judges each outlet by its own load when the UPS has no mains input in its model', () => {
    const p = upsPlan(null, 100);
    p.models.ups.ports.shift(); p.links.shift();
    for (const port of p.models.ups.ports) port.powerRating = { watts: 350, kind: 'cw', basis: 'stated' };
    expect(ups(p)).toEqual([]);
    p.models.ups.ports[0].powerRating.watts = 250;
    expect(ups(p)).toEqual(['error ups-over-load ups:1 300']);
    delete p.models.ups.ports[1].powerRating;
    expect(ups(p)).toEqual(['error ups-over-load ups:1 300', 'info value-unknown ups:2 powerRating']);
  });

  it('warns for a rating that holds only for a time, and reports when the time is not known', () => {
    const p = upsPlan(1000, 100);
    const limit = (seconds?: number) => {
      p.models.ups.ports[0].powerRating = { watts: 1000, kind: 'time-limited', basis: 'stated', ...(seconds && { seconds }) };
      return check(p).filter((f) => f.code === 'rating-time-limited' || String(f.values.missing).startsWith('powerRating'));
    };
    expect(limit(60)).toMatchObject([{ severity: 'warning', ports: ['ups:IN'], values: { seconds: 60, loadW: 600 } }]);
    expect(limit()).toMatchObject([{ code: 'value-unknown', values: { missing: 'powerRating.seconds' } }]);
  });

  it('reports a load or a rating that is not known', () => {
    expect(ups(upsPlan(600, null))).toEqual(['info value-unknown meter:AC mains.watts']);
    expect(ups(upsPlan(400, null))).toEqual(['error ups-over-load ups:IN 500', 'info value-unknown meter:AC mains.watts']);
    expect(ups(upsPlan(null, 100))).toEqual(['info value-unknown ups:IN powerRating']);
  });
});
