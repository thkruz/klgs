// Generates the small recorded session under test/fixtures/recorded/m-20260101-01 (fake values only, no real coordinates).
// Run: npx tsx scripts/make-session-fixture.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SequenceCounter, encode, toHex } from '@klgs/mission-klsat/codec';
import type { ChannelSample, Packet } from '@klgs/mission-klsat/codec';

const OUT = fileURLToPath(new URL('../test/fixtures/recorded/m-20260101-01/', import.meta.url));
const T0 = Date.UTC(2026, 0, 1, 0, 0, 0); // 2026-01-01T00:00:00Z
const SECONDS = 120;
const ch = (v: number): ChannelSample => ({ physical: v, simulated: v, effective: v, source: 2, policy: 1, quality: 0, sampleAgeMs: 100 });
const seq = new SequenceCounter();
const lines: string[] = [];
const events: object[] = [];
const rx = (t: number, p: Packet) => lines.push(JSON.stringify({ t, target: 'phone', dir: 'rx', hex: toHex(encode(p)) }));

for (let s = 0; s <= SECONDS; s++) {
  const t = T0 + s * 1000;
  const contact = s >= 20 && s < 60 ? 1 : 0;
  rx(t, {
    kind: 'housekeeping', seq: seq.next(1), utcMs: t, playback: false, mode: 1, missionElapsedS: 1000 + s, contact, sun: 2, linkMode: 1,
    channels: [ch(80 - s * 0.05), ch(3.8), ch(0.4), ch(26), ch(2.5), ch(1.5), ch(128000)], imageCount: 0, lastImageId: 0,
    captureState: 0, recorderDepth: 0, bootCount: 1,
  } as Packet);
  if (s % 5 === 0) {
    // Seconds 0 to 49: the real-coordinates switch is off but the packets carry junk finite numbers (a forged log must not leak them).
    // From second 50 on the switch is on and the packets carry fake coordinates.
    const on = s >= 50;
    rx(t + 100, {
      kind: 'gps', seq: seq.next(10), utcMs: t, playback: false, simLatDeg: 10.5, simLonDeg: -170.25, simAltKm: 510.5, simSpeedKmS: 7.5,
      receiverState: 4, realSent: on, receiverEnabled: true, satsInView: 12, satsUsed: 8, meanCn0DbHz: 33.5, hAccM: 5, fixAgeS: 0.5,
      realLatDeg: on ? 1.25 : 77.7, realLonDeg: on ? 2.5 : 88.8, realAltM: on ? 30 : 999,
    } as Packet);
  }
}
const ev = (s: number, kind: string, detail?: unknown) => events.push({ t: T0 + s * 1000, kind, target: 'phone', detail });
events.push({ t: T0 - 1000, kind: 'mission_start', detail: { missionId: 'm-20260101-01' } });
ev(0, 'hello', { type: 'hello', protocol: 2, target: 'phone', build: '0.0.0-fixture', capabilities: { battery: true, camera: true }, device: { manufacturer: 'LGE', model: 'Nexus 5' } });
ev(20, 'contact_changed', { contact: 'YES' });
ev(30, 'command_sent', { commandId: 7, name: 'PING', args: {}, sends: 1, role: 'operator', position: 'FLIGHT' });
ev(60, 'contact_changed', { contact: 'NO' });
ev(90, 'sys_event', { kind: 'LIMIT', level: 'warning', tag: 'EPS_SOC', text: 'EPS_SOC 76.0 % below red low' });
ev(100, 'command_refused', { name: 'CAPTURE', reason: 'no contact (ground refused, MISSION link mode)' });

mkdirSync(OUT, { recursive: true });
writeFileSync(OUT + 'packets.jsonl', lines.join('\n') + '\n');
writeFileSync(OUT + 'events.jsonl', events.map((e) => JSON.stringify(e)).join('\n') + '\n');
writeFileSync(OUT + 'mission.json', JSON.stringify({ missionId: 'm-20260101-01', createdUtc: new Date(T0 - 1000).toISOString() }, null, 1));
console.log(`wrote ${lines.length} packets to ${OUT}`);
