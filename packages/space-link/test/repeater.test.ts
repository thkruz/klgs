import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readRepeater, RepeaterError } from '../src';

const plain = () => ({
  id: 's', name: 'S', lonDeg: -40, note: 'left out',
  repeater: {
    version: 1, sides: { up: { toward: 'ground', gOverTDbK: 1 }, down: { toward: 'ground', eirpDbw: 38, extraLossDb: 2 } },
    channels: [{ id: 'c1', from: 'up', to: 'down', receiveHz: 6e9, sendHz: 3.775e9, bandwidthHz: 36e6, receivePolarization: 'H', sfdDbwM2: -85, amplifier: 'twta', gainMode: 'fgm' }] as any[],
  },
});

describe('the description of a repeater', () => {
  it('gives a channel the values of its sides unless it has its own', () => {
    const d = plain(); d.repeater.channels.push({ ...d.repeater.channels[0], id: 'c2', eirpDbw: 40, inverted: true, gainMode: 'alc', alcOboDb: 3, alcRangeDb: 15 });
    const { channels: [a, b], sides } = readRepeater(d);
    expect(a).toEqual({
      id: 'c1', from: 'up', to: 'down', receiveHz: 6e9, sendHz: 3.775e9, bandwidthHz: 36e6, inverted: false, receivePolarization: 'H', sendPolarization: null, gOverTDbK: 1, eirpDbw: 38,
      amplifier: { sfdDbwM2: -85, amplifier: 'twta', gainMode: 'fgm', alcOboDb: 0, alcRangeDb: 0 }, groundHopCn0DbHz: null,
    });
    expect(b).toMatchObject({ eirpDbw: 40, inverted: true, amplifier: { alcOboDb: 3, alcRangeDb: 15 } }); expect(sides.get('down')).toMatchObject({ extraLossDb: 2, terminal: null, maxOffNadirDeg: null });
  });

  it('reads the relay of klsat', () => {
    const r = readRepeater(JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/relays/klsat-relay-1.json'), 'utf8')));
    expect(r.channels.map((c) => [c.from, c.to, c.amplifier, c.groundHopCn0DbHz])).toEqual([['ground', 'space', null, 90], ['space', 'ground', null, 90]]);
  });

  it.each<[string, string, (d: any) => void]>([
    ['another version', 'repeater.version', (d) => { d.repeater.version = 2; }],
    ['one side', 'repeater.sides', (d) => { delete d.repeater.sides.down; }],
    ['a steered side without its limit', 'repeater.sides.up.maxOffNadirDeg', (d) => { d.repeater.sides.up.toward = 'spacecraft'; }],
    ['a channel to nowhere', 'repeater.channels[0].to', (d) => { d.repeater.channels[0].to = 'x'; }],
    ['a channel without its width', 'repeater.channels[0].bandwidthHz', (d) => { delete d.repeater.channels[0].bandwidthHz; }],
    ['no gain over temperature', 'repeater.channels[0].gOverTDbK', (d) => { delete d.repeater.sides.up.gOverTDbK; }],
    ['level control without its values', 'repeater.channels[0].alcOboDb', (d) => { d.repeater.channels[0].gainMode = 'alc'; }],
    ['both kinds of description', 'repeater.channels[0]', (d) => { d.repeater.channels[0].groundHopCn0DbHz = 90; }],
    ['one name for two channels', 'repeater.channels', (d) => { d.repeater.channels.push(d.repeater.channels[0]); }],
  ])('refuses %s', (_, field, change) => {
    const d = plain(); change(d);
    let e: unknown; try { readRepeater(d); } catch (x) { e = x; }
    expect(e).toBeInstanceOf(RepeaterError); expect((e as RepeaterError).field).toBe(field);
  });
});
