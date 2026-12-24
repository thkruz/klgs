import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KLSAT_TLE, OrbitModel } from '@klgs/passes';
import { Ground } from '../src/ground';

const fixtures = JSON.parse(readFileSync(join(__dirname, '../../../missions/klsat/protocol/hello-fixtures.json'), 'utf8')) as { name: string; text: string }[];
const named = (name: string) => JSON.parse(fixtures.find((f) => f.name === name)!.text);
const model = new OrbitModel(KLSAT_TLE), START = Date.UTC(2026, 11, 19, 6);
const dir = mkdtempSync(join(tmpdir(), 'klsat-listen-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let runs = 0;
/** A craft that has not been heard yet: the ground has no contact flag from it. */
function rig(listensAlways: boolean, radio = true) {
  let t = START;
  const g = new Ground({ sessionsDir: join(dir, String(runs++)), schedulesDir: join(__dirname, '..', 'schedules'), port: 0, hosts: [], liveSchedule: true, ootkVersion: 'test', now: () => t });
  const h = named('hello-sim-klsat-2'); h.capabilities.link = { ...named('hello-sim-link-listens-always').capabilities.link, listensAlways };
  if (!radio) delete h.craft.radio;
  const sent: unknown[] = [];
  g.flightConnected('sim', { send: (d: unknown) => {
    if (typeof d !== 'string') sent.push(d);
    else if (JSON.parse(d).type === 'link_reset') queueMicrotask(() => g.flightText('sim', JSON.stringify({ type: 'link_reset_ack', ok: true })));
  }, close: () => undefined } as never);
  g.flightText('sim', JSON.stringify(h));
  g.handleMessage('instructor', { type: 'link_mode', mode: 'MISSION' } as never);
  const { current, currentMeta } = (g.snapshot('instructor', 0, 'FLIGHT').instructor!.schedule as any), p = currentMeta.passes[0];
  const mid = current.startUtcMs + (p.aosS + p.losS) * 500;
  return {
    g, sent, mid,
    /** Out of its own contact list the craft does not transmit. */
    fly(utcMs: number) {
      const e = model.sat.eci(new Date(utcMs))!, r = [e.position.x, e.position.y, e.position.z], n = Math.hypot(...r), [x, y, z] = r.map((c) => c / n) as [number, number, number];
      g.flightText('sim', JSON.stringify({ type: 'sim_state', utcMs, rate: 1, linkMode: 'MISSION', transmitting: false, rKm: r, vKmS: [e.velocity.x, e.velocity.y, e.velocity.z], q: [-y, x, 0, 1 + z].map((c) => c / Math.sqrt(2 + 2 * z)) }));
    },
    refusal: () => g.snapshot('operator', 0, 'FLIGHT').view!.refuseReason, step: (ms: number) => { t += ms; },
  };
}

describe('a craft that listens outside its contact list', () => {
  it('gets a command while the selected station sees it, though it is silent', async () => {
    const r = rig(true); await Promise.resolve(); r.fly(r.mid);
    expect(r.refusal()).toBeNull();
    const ping = (o: object) => { const { stage, reason } = r.g.command('operator', { type: 'command', name: 'PING' } as never, o)!; return [stage, reason]; };
    // COP-1 starts when the craft has been heard, so the first call is an expedited one.
    expect(ping({})).toEqual(['refused', expect.stringMatching(/start it, or send expedited/)]);
    expect(ping({ expedited: true })).toEqual(['sent', null]);
    r.step(1000); r.fly(r.mid + 1000); r.g.networkTick();
    expect(r.sent.length).toBeGreaterThan(0);
  });

  it('gets none below the mask, nor while the dish follows another craft', () => {
    const r = rig(true); r.fly(r.mid - 3600_000);
    expect(r.refusal()).toMatch(/no contact/);
    r.fly(r.mid); expect(r.refusal()).toBeNull();
    const { sites } = r.g as any; sites.join('phone'); sites.assign('primary', 'phone');
    expect(r.refusal()).toMatch(/no contact/);
  });

  it('is refused as before when the craft does not say so, or when its radio is not modeled', () => {
    for (const r of [rig(false), rig(true, false)]) { r.fly(r.mid); expect(r.refusal()).toMatch(/no contact/); }
  });
});
