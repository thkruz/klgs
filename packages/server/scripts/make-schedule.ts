// Generates schedule files. Run from ground/:
//   npm run schedule                                   -> schedules/demo.json + demo.meta.json (accelerated demo)
//   npm run schedule -- --endurance --hours 40 [--start <iso>] [--out schedules/endurance.json] [--link MISSION|ENGINEERING]
//        -> a real-time (rate 1) schedule that starts at --start (default: now) and runs --hours hours; also writes <out>.meta.json
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDemoSchedule, buildEnduranceSchedule } from '@klgs/passes';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const value = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const groundRoot = fileURLToPath(new URL('../', import.meta.url));

if (flag('endurance')) {
  const hours = Number(value('hours') ?? 40);
  const startIso = value('start');
  const startMs = startIso ? Date.parse(startIso) : Date.now();
  if (!Number.isFinite(hours) || hours <= 0) throw new Error('--hours must be a positive number');
  if (!Number.isFinite(startMs)) throw new Error(`--start is not an ISO date: ${startIso}`);
  const link = value('link');
  if (link !== undefined && link !== 'MISSION' && link !== 'ENGINEERING') throw new Error('--link must be MISSION or ENGINEERING');
  const out = resolve(groundRoot, value('out') ?? 'schedules/endurance.json');
  const { schedule, meta } = buildEnduranceSchedule({ missionId: 'endurance', hours, startMs, linkMode: link });
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(schedule));
  writeFileSync(out.replace(/\.json$/, '') + '.meta.json', JSON.stringify(meta, null, 1) + '\n');
  console.log(JSON.stringify({ out, startIso: meta.startIso, events: schedule.events.length, endurance: meta.endurance, notes: meta.notes }, null, 1));
} else {
  const { schedule, meta } = buildDemoSchedule({ missionId: 'bundled' });
  const dir = groundRoot + 'schedules/';
  mkdirSync(dir, { recursive: true });
  writeFileSync(dir + 'demo.json', JSON.stringify(schedule, null, 1) + '\n');
  writeFileSync(dir + 'demo.meta.json', JSON.stringify(meta, null, 1) + '\n');
  console.log(JSON.stringify({ rate: schedule.rate, events: schedule.events, meta }, null, 1));
}
