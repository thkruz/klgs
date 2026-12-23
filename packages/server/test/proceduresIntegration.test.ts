import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { startServer } from '../src/app';
import type { RunningServer } from '../src/app';
import type { ClientMessage, Snapshot } from '@klgs/mission/api';
import { FakeFlight } from './fakeFlight';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let srv: RunningServer; let dir: string; let flight: FakeFlight; let beat: ReturnType<typeof setInterval>;
const socks: WebSocket[] = [];

function consoleAt(role: 'operator' | 'instructor', pos: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/console?role=${role}&pos=${pos}`);
  socks.push(ws);
  const c = { last: null as Snapshot | null, notices: [] as string[], send: (m: ClientMessage) => ws.send(JSON.stringify(m)) };
  ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.type === 'state') c.last = m; else if (m.type === 'notice') c.notices.push(m.text); });
  return c;
}
async function until<T>(fn: () => T | false | undefined | null, what: string, ms = 6000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`timeout waiting for ${what}`); await sleep(40); }
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'klsat-proc-int-'));
  srv = await startServer({ port: 0, devToken: 'dev', sessionsDir: join(dir, 'sessions'), frameStaleMs: 1500, autoListMinMs: 300, broadcastMs: 80, quiet: true });
  flight = new FakeFlight({ port: srv.port, token: 'dev', target: 'sim', soc: 80 });
  await flight.connect(); flight.hello();
  await until(() => flight.messages.find((m) => m.type === 'paired'), 'paired');
  flight.mode = 1; flight.linkMode = 0; // ENGINEERING link: commands allowed without contact
  beat = setInterval(() => { if (flight.open) flight.beacon(); }, 100);
});
afterAll(async () => { clearInterval(beat); for (const s of socks) try { s.close(); } catch { /* ignore */ } try { flight.close(); } catch { /* ignore */ } await srv.close(); await sleep(300); rmSync(dir, { recursive: true, force: true }); });

const run = (c: ReturnType<typeof consoleAt>) => c.last?.view?.procedures.run ?? null;

describe('procedures on the ground', () => {
  it('flies the pass start checkout to completion; the other consoles see it, the timeline marks the command, the report is served', async () => {
    const flightCon = consoleAt('operator', 'FLIGHT'); const wall = consoleAt('operator', 'WALL'); const eps = consoleAt('operator', 'EPS');
    await until(() => flightCon.last?.view?.mode === 'NOMINAL' && wall.last?.view && eps.last?.view, 'views');
    flightCon.send({ type: 'proc', action: 'start', procedureId: 'pass-start-checkout' });
    await until(() => run(flightCon)?.state === 'waiting-operator' && run(flightCon)?.prompt?.kind === 'confirm', 'confirm prompt');
    // the wall shows the same run, and EPS lists it beside its own
    await until(() => run(wall)?.current === run(flightCon)?.current && eps.last?.view?.procedures.others[0]?.runId === run(flightCon)?.runId, 'run seen by all');
    expect(run(eps)).toBeNull();
    const v = run(flightCon)!;
    expect(v.steps.slice(0, 8).map((s) => s.result)).toEqual(Array(8).fill('passed'));
    // EPS did not start it and may not control it
    eps.send({ type: 'proc', action: 'continue' });
    await until(() => eps.notices.find((n) => /EPS position has no procedure run/.test(n)), 'no own run notice');
    eps.send({ type: 'proc', action: 'abort', runId: v.runId });
    await until(() => eps.notices.find((n) => /only FLIGHT or the instructor may control this run/.test(n)), 'refusal notice');
    wall.send({ type: 'proc', action: 'continue' });
    await until(() => wall.notices.find((n) => /read-only/.test(n)), 'wall refused');
    flightCon.send({ type: 'proc', action: 'continue' });
    await until(() => run(flightCon)?.state === 'completed', 'completed');
    const done = run(flightCon)!;
    expect(done.reportId).toBe(done.runId);
    const tl = flightCon.last!.view!.timeline.find((r) => r.name === 'PING' && r.procedure);
    expect(tl?.procedure).toEqual({ id: 'pass-start-checkout', step: 5 });
    expect(tl?.final).toBe('COMPLETED');
    const j = await (await fetch(`http://127.0.0.1:${srv.port}/api/procedure-report/${done.runId}.json`)).json() as any;
    expect(j.outcome).toBe('completed'); expect(j.startedBy).toEqual({ role: 'operator', position: 'FLIGHT' });
    expect(j.steps[4].commands[0].finalStage).toBe('completed'); expect(j.steps[6].seen).toMatch(/BATT_SOC nominal/);
    const md = await (await fetch(`http://127.0.0.1:${srv.port}/api/procedure-report/${done.runId}.md`)).text();
    expect(md).toMatch(/Pass start checkout/);
    expect((await fetch(`http://127.0.0.1:${srv.port}/api/procedure-report/nope.md`)).status).toBe(404);
    // a report with link security, here one of a procedure that no longer exists, is refused to a position that does not see it
    const reports = join(dir, 'sessions', srv.ground.missionId, 'procedures');
    writeFileSync(join(reports, 'gone-1.json'), JSON.stringify({ ...j, runId: 'gone-1', steps: [{ ...j.steps[0], condition: 'securityBadMac == false', seen: 'true' }] }));
    const status = async (path: string) => (await fetch(`http://127.0.0.1:${srv.port}${path}`)).status;
    for (const path of ['/api/procedure-report/gone-1.json', `/api/session-procedure-report/${srv.ground.missionId}/gone-1.json`]) {
      expect(await status(`${path}?pos=CYBER`)).toBe(200); expect(await status(`${path}?pos=EPS&role=instructor`)).toBe(200);
      for (const pos of ['EPS', 'WALL', 'NOPE']) expect(await status(`${path}?pos=${pos}`)).toBe(403);
    }
    const listed = async (pos: string) => (await (await fetch(`http://127.0.0.1:${srv.port}/api/session-procedure-reports/${srv.ground.missionId}?pos=${pos}`)).json() as any[]).map((x) => x.runId);
    expect(await listed('FLIGHT')).toContain('gone-1'); expect(await listed('EPS')).not.toContain('gone-1'); expect(await listed('EPS')).toContain(done.runId);
    const cat = await (await fetch(`http://127.0.0.1:${srv.port}/api/procedures`)).json() as any[];
    expect(cat.map((p) => p.id)).toContain('safe-recovery'); expect(cat[0].steps[0].n).toBe(1);
    expect(flightCon.last!.view!.procedures.reports[0].runId).toBe(done.runId);
    expect(existsSync(join(dir, 'sessions', srv.ground.missionId, 'procedures', `${done.runId}.md`))).toBe(true);
  });

  it('two positions run procedures at once, and FLIGHT stops one of them', async () => {
    const flightCon = consoleAt('operator', 'FLIGHT'), comms = consoleAt('operator', 'COMMS');
    await until(() => flightCon.last?.view?.canCommand && comms.last?.view?.canCommand, 'views');
    flightCon.send({ type: 'proc', action: 'start', procedureId: 'pass-start-checkout' });
    comms.send({ type: 'proc', action: 'start', procedureId: 'pass-start-checkout' });
    await until(() => run(flightCon)?.prompt?.kind === 'confirm' && run(comms)?.prompt?.kind === 'confirm', 'both confirm prompts');
    const ids = [run(flightCon)!, run(comms)!].map((r) => r.steps[4].commandIds[0]);
    expect(ids[0]).not.toBe(ids[1]);
    const other = flightCon.last!.view!.procedures.others;
    expect(other).toMatchObject([{ position: 'COMMS', runId: run(comms)!.runId, state: 'waiting-operator' }]);
    flightCon.send({ type: 'proc', action: 'abort', runId: other[0].runId });
    await until(() => run(comms)?.state === 'aborted' && flightCon.last!.view!.procedures.others.length === 0, 'COMMS run aborted');
    expect(run(flightCon)!.state).toBe('waiting-operator');
    flightCon.send({ type: 'proc', action: 'abort' });
    await until(() => run(flightCon)?.state === 'aborted', 'own run aborted');
  });

  it('a hazardous step needs the typed word, and a position without authority has its command refused', async () => {
    const eps = consoleAt('operator', 'EPS');
    await until(() => eps.last?.view, 'eps view');
    eps.send({ type: 'proc', action: 'start', procedureId: 'power-save' });
    await until(() => run(eps)?.prompt?.kind === 'confirm', 'confirm');
    eps.send({ type: 'proc', action: 'continue' });
    await until(() => run(eps)?.prompt?.kind === 'hazard', 'hazard prompt');
    const sent = flight.received.length;
    eps.send({ type: 'proc', action: 'confirm', text: 'WRONG' });
    await until(() => eps.notices.find((n) => /does not match/.test(n)), 'wrong word notice');
    expect(flight.received.length).toBe(sent);
    eps.send({ type: 'proc', action: 'confirm', text: 'sleep' });
    // The procedure sends its next command soon after, so the count can be past one already.
    await until(() => flight.received.length > sent, 'command sent');
    // the fake craft takes the mode; the run waits for contact (canCommand stays true on ENGINEERING) and leaves power save by itself
    await until(() => run(eps)?.state === 'completed' || run(eps)?.state === 'failed', 'end of power save run', 15000);
    const r = run(eps)!;
    expect(r.steps[5].commandIds).toHaveLength(1);
    expect(flight.effects.setMode).toBeGreaterThanOrEqual(1);
    await until(() => !run(eps) || run(eps)!.state !== 'running', 'idle');
    eps.send({ type: 'proc', action: 'dismiss' });
    // PAYLOAD may not send SET_MODE: the take-picture procedure's first command is CAPTURE (allowed), so use an instructor-free check via EPS and CAPTURE
    eps.send({ type: 'proc', action: 'start', procedureId: 'take-and-retrieve-picture' });
    await until(() => run(eps)?.state === 'failed', 'authority failure', 8000);
    const f = run(eps)!;
    expect(f.steps.find((s) => s.result === 'failed')?.detail).toMatch(/CAPTURE refused: CAPTURE is outside the EPS position's authority/);
    eps.send({ type: 'proc', action: 'abort' });
    await until(() => run(eps)?.state === 'aborted', 'aborted');
    const j = JSON.parse(readFileSync(join(dir, 'sessions', srv.ground.missionId, 'procedures', `${run(eps)!.runId}.json`), 'utf8'));
    expect(j.outcome).toBe('aborted');
  });
});
