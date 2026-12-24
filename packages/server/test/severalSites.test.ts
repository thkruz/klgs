import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { KLSAT_TLE, OrbitModel, WHITE_SANDS_STATION, buildEnduranceSchedule } from '@klgs/passes';
import { parseCraftRadio, seededRandom } from '@klgs/space-link';
import { S_BAND_LEO_STATION } from '@klgs/station';
import { RadioLink } from '../src/radioLink';

const hello = JSON.parse(JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/protocol/hello-fixtures.json'), 'utf8')).find((f: any) => f.name === 'hello-sim-klsat-2').text);
const craft = parseCraftRadio(hello.craft.radio)!;
const WS = 'white-sands';
const further = [{ id: WS, config: S_BAND_LEO_STATION }];

const { meta } = buildEnduranceSchedule({ missionId: 'm', startMs: Date.UTC(2026, 11, 19), hours: 24, furtherStations: [{ id: WS, station: WHITE_SANDS_STATION }] });
const startMs = Date.parse(meta.startIso);
const model = new OrbitModel(KLSAT_TLE, meta.station);

/**
 * The first time White Sands rises first and sets first, with a minute or more in which both sites see the craft. Not a
 * pass near the zenith of either site, where its dish cannot keep up and loses the signal for a while.
 */
const found = meta.sites![1]!.passes.flatMap((w) => meta.passes
  .filter((p) => w.aosS > 300 && w.aosS < p.aosS && w.losS - p.aosS >= 60 && p.losS - w.losS >= 200 && p.maxElDeg < 60 && w.maxElDeg < 60).map((p) => ({ w, p })))[0]!;
const AOS = found.w.aosS, BOTH = Math.round((found.p.aosS + found.w.losS) / 2), SET = found.w.losS, END = found.p.losS;

function rig(sites = further) {
  let t = Date.UTC(2027, 0, 1), second = AOS - 180;
  const now = () => t;
  let radio = new RadioLink(craft, 'several', () => meta, now, undefined, undefined, undefined, sites);
  const state = (linkMode = 'MISSION') => {
    const utcMs = startMs + second * 1000;
    const e = model.sat.eci(new Date(utcMs))!; const r = [e.position.x, e.position.y, e.position.z]; const v = [e.velocity.x, e.velocity.y, e.velocity.z];
    const n = Math.hypot(...r); const [x, y, z] = r.map((c) => c / n) as [number, number, number];
    const q = [-y, x, 0, 1 + z].map((c) => c / Math.sqrt(2 + 2 * z));
    radio.stateMessage({ type: 'sim_state', utcMs, rate: 1, linkMode, transmitting: true, rKm: r, vKmS: v, q });
    radio.tick();
  };
  state();
  return {
    get radio() { return radio; },
    state,
    /** Runs to `to`, seconds of the schedule, and calls `each` on every step. */
    run(to: number, each?: (s: number) => void) { while (second < to) { second++; t += 1000; state(); each?.(second); } },
    restart(saved = JSON.parse(JSON.stringify(radio.snapshot()))) { radio = new RadioLink(craft, 'several', () => meta, now, saved, undefined, undefined, sites); state(); },
  };
}
const sent = (radio: RadioLink, direction: 'up' | 'down') => Array.from({ length: 20 }, () => radio.passes(direction)).filter(Boolean).length;

describe('several ground sites for one spacecraft', () => {
  it('has the example pass: both sites see it for a while and the western one sets first', () => {
    expect(found).toBeDefined();
  });

  it('sends from the selected site only, hands over in the overlap and receives through the whole union', () => {
    const r = rig();
    r.radio.selectSite(WS);
    const heard: boolean[] = [];
    const listen = (s: number) => { if (s > AOS + 20 && s < END - 20 && s % 10 === 0) heard.push(r.radio.passes('down')); };
    r.run(BOTH, listen);
    expect(sent(r.radio, 'up')).toBe(20);
    expect(r.radio.siteViews().map((v) => v.state)).toEqual(['locked', 'locked']);
    r.radio.selectSite('primary');
    expect(sent(r.radio, 'up')).toBe(20);
    r.radio.selectSite(WS);
    // The mask ends the pass while the craft is still above the horizon, so go on until it has gone under it.
    r.run(SET + 150, listen);
    // The wrong site stays selected after its set: nothing goes up, although the other one still receives.
    expect(sent(r.radio, 'up')).toBe(0);
    expect(r.radio.view().state).toBe('none');
    expect(sent(r.radio, 'down')).toBe(20);
    r.radio.selectSite('primary');
    expect(sent(r.radio, 'up')).toBe(20);
    expect(r.radio.view().state).toBe('locked');
    r.run(END, listen);
    expect(heard.length).toBeGreaterThan(30);
    expect(heard).not.toContain(false);
  });

  it('counts one copy of a frame and records it at one site', () => {
    const r = rig();
    r.run(BOTH);
    r.radio.count('down', true); r.radio.frameReceived(1, 0);
    expect(r.radio.truthView().counts.down).toEqual({ arrived: 1, lost: 0 });
    const received = () => ['primary', WS].map((id) => { r.radio.selectSite(id); return r.radio.contactRecorder.records()[0]?.downlinkFrames.received; });
    expect(received()).toEqual([1, 0]);
  });

  it('draws once against the chance that any site gets the frame', () => {
    const r = rig();
    r.run(BOTH);
    // Each receiver gets so much local noise that it gets half of the frames.
    for (const id of ['primary', WS]) { r.radio.selectSite(id); r.radio.setNoise('down', r.radio.view().marginDb!); }
    const random = seededRandom('several');
    const got = Array.from({ length: 200 }, () => r.radio.passes('down'));
    expect(got).toEqual(Array.from({ length: 200 }, () => random() < 0.75));
  });

  it('takes the best site for the symbol errors, and keeps the noise of one receiver at that site', () => {
    const r = rig();
    r.run(BOTH);
    const clean = r.radio.symbolErrorRate('down')!;
    r.radio.setNoise('down', 60);
    expect(r.radio.view().state).toBe('weak');
    expect(r.radio.symbolErrorRate('down')!).toBeLessThan(0.01);
    r.radio.selectSite(WS);
    expect(r.radio.view().state).toBe('locked');
    r.radio.setNoise('down', 60);
    expect(r.radio.symbolErrorRate('down')!).toBeGreaterThan(Math.max(clean, 0.1));
    // Noise at the spacecraft meets whichever site transmits.
    r.radio.setNoise('up', 90);
    expect(sent(r.radio, 'up')).toBe(0);
    r.radio.selectSite('primary');
    expect(sent(r.radio, 'up')).toBe(0);
  });

  it('gives views, commands and the prediction of the selected site, and the events of every site', () => {
    const r = rig();
    const events: (string | undefined)[] = [];
    r.radio.onResource = (e) => events.push(e.site);
    r.run(AOS - 100);
    expect(r.radio.prediction()!.pass.aosMs).toBeCloseTo(startMs + found.p.aosS * 1000, -1);
    r.radio.selectSite(WS);
    expect(r.radio.selectedSite).toBe(WS);
    expect(r.radio.prediction()!.pass.aosMs).toBeCloseTo(startMs + AOS * 1000, -1);
    r.radio.operate((s) => s.setFault('lnb', true));
    r.run(BOTH);
    expect(events).toContain(WS);
    expect(events).not.toContain('primary');
    expect(r.radio.stationTruth()).not.toEqual((r.radio.selectSite('primary'), r.radio.stationTruth()));
    expect(() => r.radio.selectSite('nowhere')).toThrow(RangeError);
  });

  it('shows of each site only what the ground knows', () => {
    const r = rig();
    r.run(BOTH);
    const views = r.radio.siteViews();
    expect(views.map((v) => [v.id, v.name, v.radiates])).toEqual([['primary', meta.station.name, true], [WS, WHITE_SANDS_STATION.name, false]]);
    for (const v of views) expect(Object.keys(v).sort()).toEqual(['dish', 'id', 'marginDb', 'name', 'pass', 'radiates', 'state']);
    expect(Object.keys(views[1]!.pass!).sort()).toEqual(['aosMs', 'losMs', 'maxElevationDeg']);
    expect(Math.abs(views[1]!.pass!.losMs - (startMs + SET * 1000))).toBeLessThan(1000);
  });

  it('keeps the selection and both stations over a restart in the overlap', () => {
    const r = rig();
    r.radio.selectSite(WS);
    r.run(BOTH);
    r.radio.operate((s) => s.setFault('lnb', true));
    r.radio.selectSite('primary');
    r.radio.operate((s) => s.setDishMode('stow'));
    r.radio.selectSite(WS);
    const saved = JSON.parse(JSON.stringify(r.radio.snapshot()));
    r.restart(saved);
    expect(r.radio.selectedSite).toBe(WS);
    expect(r.radio.stationTruth()).toEqual((r.restart(saved), r.radio.stationTruth()));
    const again = r.radio.snapshot();
    expect(again.sites![WS]!.station).toHaveProperty('runMs', saved.sites[WS].station.runMs);
    expect(again.sites![WS]!.contacts.entries.length).toBe(saved.sites[WS].contacts.entries.length);
    r.run(BOTH + 5);
    expect(r.radio.view().state).toBe('none');
    r.radio.selectSite('primary');
    expect(r.radio.equipment().dish.mode).toBe('stow');
  });

  it('keeps the saved form of one site, and loads it with further sites', () => {
    const one = rig([]);
    one.run(AOS);
    const saved = one.radio.snapshot();
    expect(Object.keys(saved)).toEqual(['station', 'random']);
    const two = rig();
    two.restart(JSON.parse(JSON.stringify(saved)));
    expect(two.radio.selectedSite).toBe('primary');
    expect(two.radio.snapshot().station.runMs).toBe(saved.station.runMs);
  });

  it('treats a cable alike for every site', () => {
    const r = rig();
    r.run(BOTH);
    r.state('ENGINEERING');
    for (const id of ['primary', WS]) {
      r.radio.selectSite(id);
      expect(r.radio.view().state).toBe('cable');
      expect([r.radio.passes('up'), r.radio.passes('down'), r.radio.symbolErrorRate('down')]).toEqual([true, true, null]);
    }
    expect(r.radio.siteViews().map((v) => v.state)).toEqual(['cable', 'cable']);
  });

  it('has a way up and down when another site receives for the selected one, but not after the pass of the selected one', () => {
    const r = rig(); r.radio.selectSite(WS); r.run(BOTH);
    expect(r.radio.isTwoWay).toBe(true);
    r.radio.operate((s) => s.setFault('lnb', true)); r.run(BOTH + 5);
    expect(r.radio.view().state).not.toBe('locked'); expect(r.radio.isTwoWay).toBe(true);
    r.radio.operate((s) => s.setDishMode('stow')); r.run(BOTH + 8);
    expect(r.radio.siteViews()[0]!.state).toBe('locked'); expect(r.radio.isTwoWay).toBe(false);
    r.radio.operate((s) => s.setDishMode('track')); r.run(BOTH + 20); expect(r.radio.isTwoWay).toBe(true);
    r.radio.operate((s) => s.setSwitch('mute', true)); r.run(BOTH + 22); expect(r.radio.isTwoWay).toBe(false);
    r.radio.operate((s) => s.setSwitch('mute', false)); r.run(SET - 5); expect(r.radio.isTwoWay).toBe(true);
    r.run(SET + 5);
    expect(r.radio.siteViews()[0]!.state).toBe('locked'); expect(r.radio.isTwoWay).toBe(false);
    r.radio.selectSite('primary'); expect(r.radio.isTwoWay).toBe(true);
  });
});
