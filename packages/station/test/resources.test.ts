import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { observeStation, readResources, resourceEvents } from '../src';
import type { GroundStation, GroundStationInput, ResourceStat, ResourceType } from '../src';
import { rig, T0 } from './rig';

const XMIT = 'Ccsds401SpaceLinkCarrierXmit'; const RCPT = 'Ccsds401SpaceLinkCarrierRcpt';
const read = (station: GroundStation) => readResources(observeStation(station));
const of = (station: GroundStation, type: ResourceType) => read(station).find((r) => r.name.type === type)!;
const stats = (station: GroundStation) => Object.fromEntries(read(station).map((r) => [r.name.type, r.stat]));
const ALL_UP = {
  Antenna: 'operational', [XMIT]: 'operational', [RCPT]: 'operational', klgsFreqReference: 'operational', klgsSitePower: 'operational',
};
/** A station that has run long enough to be steady. */
function running() {
  const r = rig();
  r.run(5000);
  return r;
}
/** No supply at all: no mains, no generator and an empty battery. */
function blackout({ station, run }: ReturnType<typeof rig>) {
  station.setFault('generator', true);
  station.setFault('mains', true);
  run(601_000);
}

describe('the station functions', () => {
  it('are all operational in a pass, one of each', () => {
    const { station } = running();
    expect(stats(station)).toEqual(ALL_UP);
    expect(read(station).map((r) => r.name.instance)).toEqual([1, 1, 1, 1, 1]);
  });

  it.each<[string, ResourceType, ResourceStat, (s: GroundStation) => void, Partial<GroundStationInput>?]>([
    ['the dish is stowed', 'Antenna', 'halted', (s) => s.setDishMode('stow')],
    ['the dish is in manual', 'Antenna', 'halted', (s) => s.pedestal.setTrackingMode('manual')],
    ['the converter is switched off', XMIT, 'halted', (s) => s.setSwitch('buc', false)],
    ['the amplifier is switched off', XMIT, 'halted', (s) => s.setSwitch('hpa', false)],
    ['the converter is muted', XMIT, 'configured', (s) => s.setSwitch('mute', true)],
    ['the amplifier output is off', XMIT, 'configured', (s) => s.frontEnd.hpa.toggleOutput()],
    ['the reference is off', XMIT, 'configured', (s) => s.frontEnd.gpsdo.setPower(false)],
    ['nothing comes out', XMIT, 'interrupted', (s) => { s.frontEnd.buc.state.loFrequency = 900 as typeof s.frontEnd.buc.state.loFrequency; }],
    ['there is no carrier', RCPT, 'configured', () => {}, { target: null }],
    ['the reference warms up', 'klgsFreqReference', 'halted', (s) => { s.frontEnd.gpsdo.state.warmupTimeRemaining = 600; }],
    ['the reference is in holdover', 'klgsFreqReference', 'configured', (s) => s.frontEnd.gpsdo.setGnssSwitch(false)],
  ])('when %s: %s is %s', (_, type, stat, change, input) => {
    const { station, run } = running();
    change(station);
    run(2000, input);
    expect(of(station, type).stat).toBe(stat);
  });

  it('has an antenna that is configured while its control unit starts up', () => {
    const r = running();
    r.run(1000, { isPlantPowered: false });
    r.run(1000);
    expect(of(r.station, 'Antenna')).toMatchObject({ stat: 'configured', conditions: ['pedestal.not-operational'] });
  });

  it('stays operational on the generator or the battery', () => {
    const { station, run } = running();
    station.setFault('mains', true);
    run(1000);
    expect(of(station, 'klgsSitePower').stat).toBe('operational');
    run(20_000);
    expect(stats(station)).toEqual(ALL_UP);
  });

  it('are interrupted without power, and show no condition for it', () => {
    const r = running();
    blackout(r);
    expect(stats(r.station)).toEqual({
      Antenna: 'interrupted', [XMIT]: 'interrupted', [RCPT]: 'interrupted', klgsFreqReference: 'interrupted', klgsSitePower: 'interrupted',
    });
    expect(of(r.station, 'Antenna').conditions).toEqual([]);
    expect(of(r.station, 'klgsSitePower').conditions).toEqual([]);
  });

  it.each<['buc' | 'hpa' | 'lnb' | 'pedestal', ResourceType]>([
    ['buc', XMIT], ['hpa', XMIT], ['lnb', RCPT], ['pedestal', 'Antenna'],
  ])('shows a broken %s as interrupted, and not the cause', (fault, type) => {
    const { station, run } = running();
    station.setFault(fault, true);
    run(2000);
    const found = of(station, type);
    expect(found.stat).toBe('interrupted');
    // The control unit reports its own fault on the panel. A dead device reports nothing that names the fault.
    if (fault === 'pedestal') expect(found.conditions).toContain('pedestal.acu-fault');
    else expect(found.conditions.filter((c) => /fault|broken/.test(c))).toEqual([]);
    expect(Object.keys(found).sort()).toEqual(['conditions', 'name', 'realizedBy', 'stat']);
  });

  it('has an antenna that is interrupted at its azimuth limit', () => {
    const seen = observeStation(running().station);
    const stat = () => readResources(seen).find((x) => x.name.type === 'Antenna')!.stat;
    expect(stat()).toBe('operational');
    // The first station's dish turns without a limit, so the reading is made by hand.
    seen.equipment.dish.conditions = ['pedestal.azimuth-limit'];
    expect(stat()).toBe('interrupted');
  });

  it('has a transmit function that is interrupted by a high-power trip', () => {
    const seen = observeStation(running().station);
    // The first station has no trip level, so the reading is made by hand.
    seen.equipment.transmit.amplifier.outputEnabled = false;
    seen.equipment.transmit.amplifier.outputDbm = null;
    seen.equipment.transmit.conditions.push('hpa.high-power-trip');
    expect(readResources(seen).find((r) => r.name.type === XMIT)!.stat).toBe('interrupted');
  });

  it('changes nothing in the station', () => {
    const { station, run } = running();
    station.setFault('mains', true);
    run(3000);
    const before = station.snapshot();
    const first = read(station);
    expect(read(station)).toEqual(first);
    expect(station.snapshot()).toEqual(before);
  });
});

describe('the events of the station functions', () => {
  it('come one for each change, with the time of the reading', () => {
    const { station, run } = running();
    const before = read(station);
    expect(resourceEvents(before, read(station), { runMs: 5000, utcMs: T0 + 5000 })).toEqual([]);
    station.setSwitch('mute', true);
    station.setDishMode('stow');
    run(1000);
    const at = { runMs: 6000, utcMs: T0 + 6000 };
    expect(resourceEvents(before, read(station), at)).toEqual([
      { name: { type: 'Antenna', instance: 1 }, event: 'statusChange', value: 'halted', ...at },
      { name: { type: XMIT, instance: 1 }, event: 'statusChange', value: 'configured', ...at },
    ]);
  });

  it('do not come from the first reading after a restore', () => {
    const first = running();
    first.station.setSwitch('mute', true);
    first.run(1000);
    const before = read(first.station);
    const second = rig(first.save());
    const at = { runMs: 6000, utcMs: T0 + 6000 };
    expect(resourceEvents(null, read(second.station), at)).toEqual([]);
    expect(resourceEvents(before, read(second.station), at)).toEqual([]);
  });
});

describe('the types file', () => {
  it('imports only types, from files that import nothing', () => {
    const source = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
    const imports = (text: string) => text.split('\n').filter((l) => /^(import|export .* from)\b/.test(l));
    expect(imports(source('resources/types.ts'))).toEqual(["import type { ReceiveChainView, StationEquipmentView } from '../types';"]);
    expect(imports(source('types.ts'))).toEqual([]);
  });
});
