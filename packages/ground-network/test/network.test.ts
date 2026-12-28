import { describe, expect, it } from 'vitest';
import { TCP_FLAG } from '@klgs/packet-capture';
import { GroundNetwork, statusCollector, statusReporter } from '../src/index';
import { receive } from '../src/tcp';
import type { Connection, TcpHost } from '../src/tcp';
import type { App, NetworkSpec, SiteFrame } from '../src/index';
import { asText, quiet, START, twoSites } from './spec';

/** Writes down everything that happens to it. */
const recorder = (listen: Partial<App> = {}): { log: string[]; app: App } => {
  const log: string[] = [];
  return {
    log,
    app: {
      open: (_h, _c, peer, incoming) => { log.push(`open ${incoming ? 'from' : 'to'} ${peer.ip}`); },
      data: (_h, _c, d) => { log.push(`data ${d.length}`); },
      close: (_h, _c, reason) => { log.push(`close ${reason}`); },
      datagram: (_h, d) => { log.push(`datagram ${new TextDecoder().decode(d.data)}`); },
      ...listen,
    },
  };
};
const pair = (server: Partial<App> = { tcp: [4556] }, loss?: number) => {
  const a = recorder({ udp: [1113] }), b = recorder({ udp: [1113], ...server }), frames: SiteFrame[] = [];
  const spec = quiet(twoSites({ ops: { test: a.app }, modem: { test: b.app }, loss }));
  return { a, b, frames, spec, net: new GroundNetwork(spec, { startMs: START, onFrame: (f) => frames.push(f) }) };
};
const bytes = (n: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => i * 7);
const etherType = (f: SiteFrame): number => f.data[12] * 256 + f.data[13];
const ipFrames = (frames: SiteFrame[], site: string): SiteFrame[] => frames.filter((f) => f.site === site && etherType(f) === 0x0800);

it('fires a timer exactly once when advancing up to its deadline', () => {
  const fired: string[] = [];
  const { net } = pair({ timer: (_host, name) => fired.push(name) });
  net.host('modem', 'test').after(10, 'sample');
  net.advanceTo(START + 9);
  expect(fired).toEqual([]);
  net.advanceTo(START + 10);
  expect(fired).toEqual(['sample']);
  net.advanceTo(START + 11);
  expect(fired).toEqual(['sample']);
});

describe('routine traffic', () => {
  const run = (seed: number): { frames: SiteFrame[]; net: GroundNetwork } => {
    const frames: SiteFrame[] = [];
    const net = new GroundNetwork(twoSites(), { startMs: START, seed, onFrame: (f) => frames.push(f) });
    net.advanceTo(START + 120_000);
    return { frames, net };
  };

  it('gives the same frames for the same seed, and others for another seed', () => {
    const first = asText(run(5).frames);
    expect(first.length).toBeGreaterThan(200);
    expect(asText(run(5).frames)).toEqual(first);
    expect(asText(run(6).frames)).not.toEqual(first);
  });

  it('does not depend on the size of the time steps', () => {
    const frames: SiteFrame[] = [];
    const net = new GroundNetwork(twoSites(), { startMs: START, seed: 5, onFrame: (f) => frames.push(f) });
    for (let t = 0; t <= 120_000; t += 37) net.advanceTo(START + t);
    net.advanceTo(START + 120_000);
    expect(asText(frames)).toEqual(asText(run(5).frames));
  });

  it('gets an answer to every request', () => {
    const { net } = run(5);
    for (const app of ['time', 'names']) { const s = net.host('modem', app).state; expect(s.answered).toBe(s.asked); expect(s.asked).toBeGreaterThan(5); }
    expect(net.host('modem', 'status').state).toMatchObject({ sent: 12, answered: 12 });
    expect(net.host('services', 'status').state.latest).toMatchObject([{ machine: 'modem', status: { sequence: 12 } }]);
  });

  it('gives frames in time order', () => {
    const times = run(5).frames.map((f) => f.timeNs);
    expect(times.every((t, i) => i === 0 || t >= times[i - 1])).toBe(true);
  });
});

describe('frames', () => {
  it('asks for the hardware address once, and shows the router at each site', () => {
    const { net, frames, b } = pair();
    const send = (): void => net.host('ops', 'test').sendTo('modem', 1113, new TextEncoder().encode('hi'), 1113);
    send(); net.advanceTo(START + 1000); send(); net.advanceTo(START + 2000);
    expect(b.log).toEqual(['datagram hi', 'datagram hi']);
    expect(frames.filter((f) => etherType(f) === 0x0806).map((f) => `${f.site} ${f.data[21]}`)).toEqual(['center 1', 'center 2', 'station 1', 'station 2']);
    const [here] = ipFrames(frames, 'center'), [there] = ipFrames(frames, 'station');
    expect([here.data[22], there.data[22]]).toEqual([64, 62]);
    expect(here.data.slice(26, 34)).toEqual(there.data.slice(26, 34));
    expect(here.data.slice(0, 12)).not.toEqual(there.data.slice(0, 12));
  });

  it('sends nothing but questions to an unused local address', () => {
    const { net, frames } = pair();
    net.host('ops', 'test').sendTo('192.0.2.77', 1113, bytes(3), 1113);
    net.advanceTo(START + 1000);
    expect(frames.map(etherType)).toEqual([0x0806]);
  });
});

describe('TCP', () => {
  it('carries data in both directions and closes both ends once', () => {
    const got: Uint8Array[] = [];
    const { net, a, b } = pair({ tcp: [4556], data: (h, c, d) => { got.push(d); if (got.reduce((n, x) => n + x.length, 0) === 200_000) { h.write(c, bytes(10)); h.end(c); } } });
    const h = net.host('ops', 'test'), c = h.connect('modem', 4556);
    h.write(c, bytes(200_000));
    net.advanceTo(START + 60_000);
    expect(Buffer.concat(got).equals(Buffer.from(bytes(200_000)))).toBe(true);
    expect(a.log).toEqual(['open to 198.51.100.20', 'data 10', 'close finished']);
    expect(b.log).toEqual(['open from 192.0.2.10', 'close finished']);
  });

  it('repairs lost packets', () => {
    const got: Uint8Array[] = [];
    const { net } = pair({ tcp: [4556], data: (_h, _c, d) => { got.push(d); } }, 0.1);
    const h = net.host('ops', 'test');
    h.write(h.connect('modem', 4556), bytes(30_000));
    net.advanceTo(START + 600_000);
    expect(Buffer.concat(got).equals(Buffer.from(bytes(30_000)))).toBe(true);
  });

  it('is refused at a closed port', () => {
    const { net, a, b } = pair({});
    net.host('ops', 'test').connect('modem', 4556);
    net.advanceTo(START + 1000);
    expect([a.log, b.log]).toEqual([['close refused'], []]);
  });

  it('takes another delay and loss for a link, keeps them when saved, and goes back', () => {
    const { net, b, spec } = pair();
    const arrives = (n: GroundNetwork, afterMs: number) => { const before = b.log.length; n.host('ops', 'test').connect('modem', 4556); const t = n.nowMs; n.advanceTo(t + afterMs); return b.log.length > before; };
    net.setLinkQuality('station', 'center', { latencyMs: 400 });
    expect(arrives(net, 700)).toBe(false); net.advanceTo(net.nowMs + 5000); expect(b.log).toHaveLength(1);
    net.setLinkQuality('center', 'station', { latencyMs: 20, loss: 1 });
    const later = GroundNetwork.restore(spec, net.save()); expect(arrives(later, 30_000)).toBe(false);
    later.setLinkQuality('center', 'station', null); expect(arrives(later, 500)).toBe(true);
    for (const bad of [{ latencyMs: -1 }, { latencyMs: NaN }, { latencyMs: 1, jitterMs: Infinity }, { latencyMs: 1, loss: 1.1 }, { latencyMs: 1, loss: NaN }]) expect(() => net.setLinkQuality('center', 'station', bad)).toThrow(RangeError);
    expect(() => net.setLinkQuality('center', 'nowhere', null)).toThrow(RangeError);
  });
  it('gives up over a cut link, and works again after the repair', () => {
    const { net, a, b } = pair();
    net.setLink('station', 'center', false);
    net.host('ops', 'test').connect('modem', 4556);
    net.advanceTo(START + 62_000);
    expect(a.log).toEqual([]);
    net.advanceTo(START + 64_000);
    expect(a.log).toEqual(['close timeout']);
    net.setLink('center', 'station', true);
    net.host('ops', 'test').connect('modem', 4556);
    net.advanceTo(START + 65_000);
    expect(b.log).toEqual(['open from 192.0.2.10']);
  });

  it('tells the other end after a power cut, when it sends again', () => {
    const { net, a } = pair();
    const h = net.host('ops', 'test'), c = h.connect('modem', 4556);
    net.advanceTo(START + 1000);
    net.setPower('modem', false); net.setPower('modem', true);
    h.write(c, bytes(5));
    net.advanceTo(START + 2000);
    expect(a.log).toEqual(['open to 198.51.100.20', 'close reset']);
  });
});

describe('TCP that goes wrong', () => {
  it('never leaves a closed connection behind on a bad link', () => {
    // The FIN of the other end can be lost for good after ours was acknowledged.
    let opened = 0, closed = 0;
    const server = recorder({ tcp: [4556] }).app;
    const client: App = {
      open: (h, c) => { h.end(c); },
      close: () => { closed++; },
      start: (h) => h.after(0, 'next'),
      timer: (h) => { opened++; h.connect('modem', 4556); if (opened < 3000) h.after(1000, 'next'); },
    };
    const net = new GroundNetwork(quiet(twoSites({ ops: { test: client }, modem: { test: server }, loss: 0.4 })), { startMs: START, seed: 3 });
    net.advanceTo(START + 4_000_000);
    expect([opened, closed]).toEqual([3000, 3000]);
  }, 30_000);

  it('ignores a reset with wrong numbers', () => {
    const closed: string[] = [];
    const host = { closed: (_c, reason) => { closed.push(reason); }, remove: () => undefined } as Partial<TcpHost> as TcpHost;
    const c = (state: Connection['state']): Connection => ({
      id: 1, app: 'test', port: 1, peer: { ip: '192.0.2.10', port: 2 }, incoming: false, state, next: 100, expected: 500,
      waiting: [], sent: [], ending: false, finSent: false, peerDone: false, told: false, retries: 0, timer: 0,
    });
    const reset = (seq: number, ack: number, flags: number) => ({ kind: 'tcp' as const, from: '192.0.2.10', to: '192.0.2.11', fromPort: 2, toPort: 1, id: 0, ttl: 64, seq, ack, flags, data: new Uint8Array(0) });
    receive(host, c('open'), reset(501, 0, TCP_FLAG.RST));
    receive(host, c('syn-sent'), reset(0, 99, TCP_FLAG.RST | TCP_FLAG.ACK));
    receive(host, c('syn-sent'), reset(0, 100, TCP_FLAG.RST));
    expect(closed).toEqual([]);
    receive(host, c('open'), reset(500, 0, TCP_FLAG.RST));
    receive(host, c('syn-sent'), reset(0, 100, TCP_FLAG.RST | TCP_FLAG.ACK));
    expect(closed).toEqual(['reset', 'refused']);
  });
});

describe('status reports', () => {
  it('counts a report without an answer once, and leaves no connection behind', () => {
    const slow: App = { tcp: [9000], data: () => undefined };
    const spec = quiet(twoSites({ ops: { test: statusReporter({ collector: 'modem', port: 9000, everyMs: 20_000, answerMs: 5000 }) }, modem: { test: slow } }));
    const net = new GroundNetwork(spec, { startMs: START });
    for (let t = 0; t < 10; t++) { net.advanceTo(START + t * 20_000 + 19_000); net.setPower('modem', false); net.setPower('modem', true); }
    net.advanceTo(START + 199_900);
    const { sent, failed, answered, waiting } = net.host('ops', 'test').state;
    expect(sent).toBe(10);
    expect(Number(failed) + (waiting as number[]).length).toBe(10);
    expect(answered).toBeUndefined();
    net.setPower('modem', false);
    net.advanceTo(START + 1_000_000);
    const saved = JSON.parse(net.save()) as { machines: { ops: { connections: unknown[] } } };
    expect(saved.machines.ops.connections.length).toBeLessThanOrEqual(5);
  });

  it('reads lines that are split inside a character or share a segment', () => {
    const { app, log } = recorder();
    const net = new GroundNetwork(quiet(twoSites({ ops: { test: app }, modem: { test: statusCollector({ port: 9000 }) } })), { startMs: START });
    const h = net.host('ops', 'test'), c = h.connect('modem', 9000), line = new TextEncoder().encode('{"machine":"é"}\n{"machine":"b"}\n');
    h.write(c, line.slice(0, 13)); h.write(c, line.slice(13));
    net.advanceTo(START + 1000);
    expect((net.host('modem', 'test').state.latest as { machine: string }[]).map((x) => x.machine)).toEqual(['é', 'b']);
    expect(log.slice(1)).toEqual(['data 3', 'data 3']);
  });

  it('forgets a half line at a power cut', () => {
    const net = new GroundNetwork(quiet(twoSites({ ops: { test: {} }, modem: { test: statusCollector({ port: 9000 }) } })), { startMs: START });
    const h = net.host('ops', 'test');
    h.write(h.connect('modem', 9000), new TextEncoder().encode('{"mach'));
    net.advanceTo(START + 1000);
    expect(Object.keys(net.host('modem', 'test').state.partial as object)).toHaveLength(1);
    net.setPower('modem', false); net.setPower('modem', true);
    expect(net.host('modem', 'test').state.partial).toEqual({});
  });
});

describe('power', () => {
  it('keeps the state, drops the timers and starts the programs again', () => {
    let starts = 0;
    const app: App = { start: (h) => { starts++; h.after(1000, 'tick'); }, timer: (h) => { h.state.ticks = Number(h.state.ticks ?? 0) + 1; h.after(1000, 'tick'); } };
    const net = new GroundNetwork(quiet(twoSites({ ops: { test: app } })), { startMs: START });
    net.advanceTo(START + 2500);
    const old = net.host('ops', 'test');
    net.setPower('ops', false);
    net.advanceTo(START + 10_000);
    expect(net.isOn('ops')).toBe(false);
    expect(() => old.after(1, 'x')).toThrow('switched off');
    net.setPower('ops', true);
    net.advanceTo(START + 11_500);
    expect([starts, net.host('ops', 'test').state.ticks]).toEqual([2, 3]);
  });
});

describe('save and restore', () => {
  it('continues with the same frames from any moment', () => {
    const spec = (): NetworkSpec => twoSites({ loss: 0.05 });
    const whole: SiteFrame[] = [], parts: SiteFrame[] = [];
    new GroundNetwork(spec(), { startMs: START, seed: 9, onFrame: (f) => whole.push(f) }).advanceTo(START + 60_000);
    let net = new GroundNetwork(spec(), { startMs: START, seed: 9, onFrame: (f) => parts.push(f) });
    for (let t = 0; t <= 60_000; t += 113) { net.advanceTo(START + t); net = GroundNetwork.restore(spec(), net.save(), { onFrame: (f) => parts.push(f) }); }
    net.advanceTo(START + 60_000);
    expect(asText(parts)).toEqual(asText(whole));
  });

  it('delivers a packet that was on its way once, and none that had arrived', () => {
    const { net, spec, b } = pair();
    net.host('ops', 'test').sendTo('modem', 1113, new TextEncoder().encode('one'), 1113);
    net.advanceTo(START + 5);
    const saved = net.save();
    const later = GroundNetwork.restore(spec, saved);
    later.advanceTo(START + 1000);
    expect(b.log).toEqual(['datagram one']);
    GroundNetwork.restore(spec, later.save()).advanceTo(START + 100_000);
    expect(b.log).toEqual(['datagram one']);
  });

  it('keeps a status that looks like saved bytes', () => {
    const { app } = recorder(), spec = twoSites({ ops: { test: app } });
    const net = new GroundNetwork(spec, { startMs: START }), h = net.host('ops', 'test');
    const lines = ['{"machine":"a","$bytes":"%%%"}', '{"machine":"b","$bytes":"aGk="}', '{"machine":"c","$$bytes":{"$bytes":1}}'];
    h.write(h.connect('services', 8080), new TextEncoder().encode(`${lines.join('\n')}\n`));
    net.advanceTo(START + 1000);
    const again = GroundNetwork.restore(spec, net.save());
    const latest = again.host('services', 'status').state.latest as { machine: string; status: object }[];
    expect(latest.filter((x) => x.machine !== 'modem').map((x) => JSON.stringify(x.status))).toEqual(lines);
    expect(again.save()).toBe(net.save());
  });

  it('refuses to save, move the time or switch power while an event is half done', () => {
    const errors: string[] = [];
    const attempt = (work: () => void): void => { try { work(); } catch (e) { errors.push((e as Error).message.split(' ')[0]); } };
    const all = (): void => { attempt(() => net.save()); attempt(() => net.advanceTo(START + 9000)); attempt(() => net.setPower('modem', false)); };
    let left = 1;
    const once = (): void => { if (left-- > 0) all(); };
    const spec = quiet(twoSites({ ops: { test: { udp: [1113] } }, modem: { test: { udp: [1113], datagram: all } } }));
    const net: GroundNetwork = new GroundNetwork(spec, { startMs: START, onFrame: once });
    net.host('ops', 'test').sendTo('modem', 1113, bytes(1), 1113);
    net.advanceTo(START + 1000);
    expect(errors).toEqual(['save', 'advanceTo', 'setPower', 'save', 'advanceTo', 'setPower']);
    expect(() => net.save()).not.toThrow();
  });

  it('refuses other machines', () => {
    const { net, spec } = pair();
    expect(() => GroundNetwork.restore({ ...spec, machines: spec.machines.slice(1) }, net.save())).toThrow('other machines: ops');
  });
});

describe('wrong input', () => {
  const spec = twoSites();
  it.each([
    ['used twice', { ...spec, machines: [...spec.machines, { id: 'x', site: 'center', ip: '192.0.2.10' }] }],
    ['outside the network', { ...spec, machines: [{ id: 'x', site: 'center', ip: '203.0.113.5' }] }],
    ['not an IPv4 address', { ...spec, machines: [{ id: 'x', site: 'center', ip: '192.0.2.300' }] }],
    ['unknown site', { ...spec, links: [{ between: ['center', 'moon'] as [string, string], latencyMs: 1 }] }],
  ])('refuses a network with an address or site that is %s', (text, bad) => {
    expect(() => new GroundNetwork(bad, { startMs: START })).toThrow(text);
  });

  it('refuses a step back in time, a foreign port and a datagram that does not fit', () => {
    const { net } = pair();
    const h = net.host('ops', 'test');
    expect(() => net.advanceTo(START - 1)).toThrow('back');
    expect(() => net.advanceTo(NaN)).toThrow('not a time');
    expect(() => h.after(Infinity, 'x')).toThrow('not a waiting time');
    expect(() => h.sendTo('modem', 1113, bytes(1), 53)).toThrow('does not own');
    expect(() => h.sendTo('modem', 1113, bytes(1472), 1113)).not.toThrow();
    expect(() => h.sendTo('modem', 1113, bytes(1473), 1113)).toThrow('1472');
  });

  it('does not collect ports', () => {
    const net = new GroundNetwork(twoSites(), { startMs: START });
    net.advanceTo(START + 600_000);
    expect(Object.keys((JSON.parse(net.save()) as { machines: { modem: { bound: object } } }).machines.modem.bound)).toHaveLength(1);
  });

  it('keeps the servers alive after broken requests', () => {
    const { app } = recorder({ udp: [1113] });
    const net = new GroundNetwork(twoSites({ ops: { test: app } }), { startMs: START });
    const h = net.host('ops', 'test');
    for (let n = 0; n < 60; n++) for (const port of [53, 123]) h.sendTo('services', port, Uint8Array.from({ length: n }, () => Math.floor(h.random() * 256)), 1113);
    h.write(h.connect('services', 8080), new TextEncoder().encode('{not json\n'));
    net.advanceTo(START + 60_000);
    expect(net.host('modem', 'status').state).toMatchObject({ sent: 6, answered: 6 });
  });
});
