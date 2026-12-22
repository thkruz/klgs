import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { startServer } from '../src/app';
import type { RunningServer } from '../src/app';
import type { ClientMessage, Snapshot } from '@klgs/mission/api';
import { answerContact, noHold, procedureHold, releaseHold, setHold } from '../src/hold';
import { readRunFile } from '../src/runFile';
import { FakeFlight } from './fakeFlight';

const fixtures: { name: string; from: string; text: string }[] = JSON.parse(readFileSync(new URL('../../../missions/klsat/protocol/control-fixtures.json', import.meta.url), 'utf8'));
const fixture = (name: string) => JSON.parse(fixtures.find((f) => f.name === name)!.text);

describe('contact answer logic', () => {
  const now = 1_000_000;
  it('releases by default', () => {
    expect(answerContact(noHold(), false, now).send).toEqual(fixture('contact-instruction-release'));
    expect(answerContact(noHold(), false, now, 60)).toEqual({ state: { armedS: null, untilMs: now + 60_000, procedure: false }, send: { type: 'contact_instruction', action: 'HOLD', holdS: 60 } });
  });
  it('uses an armed hold once', () => {
    const r = answerContact({ armedS: 300, untilMs: null, procedure: false }, false, now);
    expect(r.send).toEqual(fixture('contact-instruction-hold'));
    expect(r.state).toEqual({ armedS: null, untilMs: now + 300_000, procedure: false });
    expect(answerContact(r.state, false, now + 100_000).send).toEqual({ type: 'contact_instruction', action: 'HOLD', holdS: 200 });
    expect(answerContact(r.state, false, now + 301_000).send.action).toBe('RELEASE');
  });
  it('holds while a procedure runs, renews, and releases when it ends', () => {
    let r = answerContact(noHold(), true, now);
    expect(r.send.action).toBe('HOLD'); expect(r.state.procedure).toBe(true);
    expect(procedureHold(r.state, true, true, now + 100_000).send).toBeNull();
    expect(procedureHold(r.state, true, true, now + 200_000).send?.action).toBe('HOLD');
    expect(procedureHold(r.state, false, true, now + 100_000).send?.action).toBe('RELEASE');
    expect(procedureHold({ armedS: null, untilMs: now + 900_000, procedure: false }, false, true, now).send).toBeNull();
    expect(procedureHold(noHold(), true, false, now).send).toBeNull();
  });
  it('applies the HOLD control at once to an awake craft, else arms it, capped at 30 min', () => {
    expect(setHold(noHold(), 9999, false, now)).toEqual({ state: { armedS: 1800, untilMs: null, procedure: false }, send: null });
    expect(setHold(noHold(), 60, true, now).send).toEqual({ type: 'contact_instruction', action: 'HOLD', holdS: 60 });
    expect(releaseHold({ armedS: 60, untilMs: null, procedure: false }, true, now).send).toBeNull();
    expect(releaseHold({ armedS: null, untilMs: now + 1000, procedure: false }, true, now).send?.action).toBe('RELEASE');
  });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const root = join(tmpdir(), 'klgs-radio', `unit-${process.pid}`);
const servers: RunningServer[] = []; const sockets: WebSocket[] = []; const flights: FakeFlight[] = [];
const start = async (dir: string) => { const s = await startServer({ port: 0, devToken: 'dev', sessionsDir: dir, frameStaleMs: 2000, broadcastMs: 50, quiet: true }); servers.push(s); return s; };
const stop = async (s: RunningServer) => { await s.close(); servers.splice(servers.indexOf(s), 1); };
const state = async (s: RunningServer): Promise<Snapshot> => (await (await fetch(`http://127.0.0.1:${s.port}/api/state?role=instructor`)).json()) as Snapshot;
async function waitFor<T>(fn: () => Promise<T | false | undefined> | T | false | undefined, what: string): Promise<T> {
  const end = Date.now() + 5000;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timeout waiting for ${what}`); await sleep(40); }
}
async function instructor(s: RunningServer) {
  const ws = new WebSocket(`ws://127.0.0.1:${s.port}/console?role=instructor`); sockets.push(ws);
  await new Promise((ok) => ws.once('open', ok));
  return (m: ClientMessage) => ws.send(JSON.stringify(m));
}
async function connectSim(s: RunningServer) {
  const f = new FakeFlight({ port: s.port, token: 'dev', target: 'sim' }); flights.push(f);
  await f.connect(); f.hello(2, { manufacturer: 'KLSAT', model: 'Simulator' });
  await waitFor(() => f.messages.find((m) => m.type === 'paired'), 'paired');
  return f;
}
const instructions = (f: FakeFlight) => f.messages.filter((m) => m.type === 'contact_instruction');

describe('contact handshake on the server', () => {
  beforeAll(() => { mkdirSync(root, { recursive: true }); });
  afterAll(async () => {
    for (const f of flights) try { f.close(); } catch { /* ignore */ }
    for (const w of sockets) try { w.close(); } catch { /* ignore */ }
    for (const s of [...servers]) await s.close();
    await sleep(200);
    rmSync(root, { recursive: true, force: true });
  });

  it('sends nothing to an old craft that never asks, keeps an armed hold across a restart, and answers from it', async () => {
    const dir = join(root, 'a');
    let s = await start(dir);
    let f = await connectSim(s);
    const send = await instructor(s);
    send({ type: 'schedule_send' });   // a run with a schedule is what a restart resumes
    await waitFor(() => f.messages.find((m) => m.type === 'schedule'), 'schedule');
    send({ type: 'contact_hold', action: 'arm', durationS: 300, target: 'sim' });
    await waitFor(async () => (await state(s)).view?.powerSave.hold.armedS === 300, 'armed');
    await sleep(300);
    expect(instructions(f)).toEqual([]);                  // old craft: no unasked messages
    expect((await state(s)).view!.powerSave.radioControl).toBe('app');
    expect(readRunFile(dir)!.hold!.sim!.armedS).toBe(300);
    f.close(); await stop(s);

    s = await start(dir);
    f = await connectSim(s);
    expect((await state(s)).view!.powerSave.hold.armedS).toBe(300);
    f.ws.send(JSON.stringify(fixture('contact-request')));
    await waitFor(() => instructions(f).length === 1, 'answer');
    expect(instructions(f)[0]).toEqual(fixture('contact-instruction-hold'));
    expect(readRunFile(dir)!.hold!.sim!.untilMs).toBeGreaterThan(Date.now() + 290_000);

    f.ws.send(JSON.stringify(fixture('sleep-notice')));
    const v = await waitFor(async () => { const x = (await state(s)).view!.powerSave; return x.radioOffUntilMs ? x : false; }, 'radio off');
    expect(v.radioOffUntilMs! - Date.now()).toBeGreaterThan(1_190_000);
    expect(v.hold.untilMs).toBeNull();
    f.ws.send(JSON.stringify(fixture('contact-request')));
    await waitFor(() => instructions(f).length === 2, 'second answer');
    expect(instructions(f)[1]).toEqual(fixture('contact-instruction-release'));
  });
});
