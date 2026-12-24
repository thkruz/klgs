import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildDemoSchedule } from '@klgs/passes';
import { parseCraftRadio } from '@klgs/space-link';
import { S_BAND_LEO_STATION } from '@klgs/station';
import { SitePath } from '../src/sitePath';

const hello = JSON.parse(JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/protocol/hello-fixtures.json'), 'utf8')).find((f: any) => f.name === 'hello-sim-klsat-2').text);
const radio = parseCraftRadio(hello.craft.radio)!;
const { meta } = buildDemoSchedule({ missionId: 'path', fromMs: Date.UTC(2026, 11, 19) });
const startMs = Date.parse(meta.startIso), first = meta.passes[0]!;
const pass = { aosMs: startMs + first.aosS * 1000, losMs: startMs + first.losS * 1000, maxElevationDeg: first.maxElDeg };

describe('the path between a site and a spacecraft', () => {
  it('answers each question for the place, radio, station and frames it names', () => {
    const path = new SitePath(), config = S_BAND_LEO_STATION, place = meta.station;
    const elsewhere = { ...place, latDeg: place.latDeg + 3 };
    const loud = structuredClone(radio); loud.downlink.powerW *= 2;
    const questions = [
      [config, radio, place, pass, false], [config, radio, elsewhere, pass, false], [config, loud, place, pass, false],
      [config, radio, place, pass, true], [{ ...config, dish: { ...config.dish, diameterM: config.dish.diameterM / 2 } }, radio, place, pass, false],
    ] as Parameters<SitePath['prediction']>[];
    for (const q of [...questions, questions[0]!]) expect(path.prediction(...q)).toEqual(new SitePath().prediction(...q));
    expect(new Set(questions.map((q) => JSON.stringify(path.prediction(...q)))).size).toBe(questions.length);
    expect(path.orbit(elsewhere)).not.toBe(path.orbit(place));
    const kept = path.prediction(...questions[0]!); expect(path.prediction(...questions[0]!)).toBe(kept);
  });
});
