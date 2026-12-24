// A recording of one pass through the modeled radio link: every number a host can read, compared with a stored digest.
// A change of the structure of the link must leave it as it is. A change that means to alter results renews the digest.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { KLSAT_TLE, OrbitModel, buildDemoSchedule } from '@klgs/passes';
import { parseCraftRadio } from '@klgs/space-link';
import { ContactRecorder } from '@klgs/station';
import { RadioLink } from '../src/radioLink';

const hello = JSON.parse(JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/protocol/hello-fixtures.json'), 'utf8')).find((f: any) => f.name === 'hello-sim-klsat-2').text);

function record() {
  const { meta } = buildDemoSchedule({ missionId: 'recording', fromMs: Date.UTC(2026, 11, 19) });
  const pass = meta.passes[0]!, startMs = Date.parse(meta.startIso);
  const aos = startMs + pass.aosS * 1000, los = startMs + pass.losS * 1000;
  const model = new OrbitModel(KLSAT_TLE, meta.station);
  const craft = parseCraftRadio(hello.craft.radio)!;
  // The server's clock is not the craft's.
  let t = Date.UTC(2027, 0, 1);
  const now = () => t;
  const out: Record<'frames' | 'views' | 'truth' | 'station' | 'symbols' | 'prediction' | 'events' | 'contacts' | 'snapshots', unknown[]> =
    { frames: [], views: [], truth: [], station: [], symbols: [], prediction: [], events: [], contacts: [], snapshots: [] };
  let contacts = new ContactRecorder();
  const make = (saved?: ConstructorParameters<typeof RadioLink>[4]) => {
    const link = new RadioLink(craft, 'recording sim', () => meta, now, saved, contacts);
    link.onResource = (e) => out.events.push(e);
    return link;
  };
  let radio = make();
  const state = (utcMs: number, linkMode = 'MISSION') => {
    const e = model.sat.eci(new Date(utcMs))!; const r = [e.position.x, e.position.y, e.position.z]; const v = [e.velocity.x, e.velocity.y, e.velocity.z];
    const n = Math.hypot(...r); const [x, y, z] = r.map((c) => c / n) as [number, number, number];
    const q = [-y, x, 0, 1 + z].map((c) => c / Math.sqrt(2 + 2 * z));
    expect(radio.stateMessage({ type: 'sim_state', utcMs, rate: 1, linkMode, transmitting: true, rKm: r, vKmS: v, q })).toBe(true);
  };
  const sample = (second: number) => {
    radio.tick();
    out.frames.push([radio.passes('down'), radio.passes('up')]);
    radio.count('down', true); radio.count('up', false);
    out.symbols.push([radio.symbolErrorRate('down'), radio.symbolErrorRate('up')]);
    out.views.push(radio.view());
    out.truth.push(radio.truthView());
    if (second % 10 === 0) out.station.push([radio.receiveChain(), radio.equipment(), radio.stationTruth(), radio.resources(), radio.missionTimeMs]);
    if (second % 60 === 0) out.prediction.push(radio.prediction());
  };

  // Changes at seconds from the start of the pass.
  const script: Record<number, () => void> = {
    30: () => radio.setNoise('down', 4),
    40: () => radio.setNoise('up', 30),
    50: () => { radio.setNoise('down', 0); radio.setNoise('up', 0); radio.framed = true; },
    90: () => radio.operate((s) => s.weather.start({ peakMmH: 40, durationMs: 240_000, riseMs: 30_000, fallMs: 60_000 })),
    130: () => radio.operate((s) => s.setFault('lnb', true)),
    150: () => radio.operate((s) => s.setFault('lnb', false)),
    170: () => radio.operate((s) => s.power.setLoad('Receiver', false)),
    190: () => radio.operate((s) => s.power.setLoad('Receiver', true)),
    210: () => radio.operate((s) => s.setFault('mains', true)),
    // A restarted server: the station as it was, and no craft until it gives its state.
    250: () => {
      const saved = JSON.parse(JSON.stringify({ radio: radio.snapshot(), contacts: contacts.snapshot() }));
      out.snapshots.push(saved);
      t += 3_600_000;
      contacts = new ContactRecorder(saved.contacts);
      radio = make(saved.radio);
      radio.framed = true;
      out.views.push(radio.view(), radio.prediction(), radio.equipment());
    },
    280: () => radio.operate((s) => s.setFault('mains', false)),
    300: () => radio.operate((s) => s.setDishMode('stow')),
    // Frames in the same moment as a change.
    385: () => { sample(1); radio.operate((s) => s.setFault('lnb', true)); sample(1); radio.operate((s) => s.setFault('lnb', false)); },
    360: () => radio.operate((s) => s.setDishMode('track')),
    400: () => radio.connected(craft),
  };

  radio.tick();
  out.views.push(radio.view(), radio.prediction());
  const durationS = Math.floor((los - aos) / 1000);
  // From two minutes before the pass, so that the dish plans its turn and drives to the start.
  for (let second = -120; second <= durationS + 30; second++) {
    script[second]?.();
    // Ten seconds on a cable, then the modeled radio again.
    // After the new hello the craft is silent for some seconds.
    if (second < 400 || second > 405) state(aos + second * 1000, second >= 420 && second < 430 ? 'ENGINEERING' : 'MISSION');
    sample(second);
    t += 1000;
    // Between two states the link goes on from the last one.
    if (second % 5 === 0) sample(second + 1);
  }
  out.contacts.push(contacts.records(), contacts.snapshot());
  out.snapshots.push(radio.snapshot());
  return { out, durationS };
}

/**
 * The last digits of a double are not the same on every platform. Ten significant digits are, unless the value is what
 * two nearly equal numbers leave over, so nothing below 1e-9 counts. Assumed to be enough.
 */
const rounded = (_key: string, value: unknown) => (typeof value === 'number' && !Number.isInteger(value) ? Number(Number(value.toPrecision(10)).toFixed(9)) : value);

describe('the recording of a pass', () => {
  it('gives the same results as before', () => {
    const { out, durationS } = record();
    expect(durationS).toBeGreaterThan(430);
    expect(out.events.length).toBeGreaterThan(0);
    const digests = Object.fromEntries(Object.entries(out).map(([name, values]) => [name, createHash('sha256').update(JSON.stringify(values, rounded)).digest('hex').slice(0, 16)]));
    expect(digests).toEqual({
      frames: 'ed4787096be3d7d5',
      views: 'c473da3f289187f5',
      truth: '4fbd32978b5d6d1b',
      station: 'dc64d8a859bc7da6',
      symbols: '1cdf5b891006eacf',
      prediction: 'bbe4734a53c55a33',
      events: 'ae4efa225ed585b3',
      contacts: 'f6418a50c97071a0',
      snapshots: '835d40750942f5a2',
    });
  }, 60_000);
});
